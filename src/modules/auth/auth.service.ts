import { eq } from "drizzle-orm";
import { RelationalRepository } from "@/bases/repositories";
import { config } from "@/config";
import { TTL } from "@/constants";
import { EmailJobNames } from "@/enums";
import { AuthLoginTypes, JwtAction } from "@/enums/auth/auth.enums";
import { NotificationType } from "@/enums/notification/notification.enum";
import {
	generateAuthenticatedData,
	generateAuthId,
	generateAuthTokens,
	generateOTP,
	generateOTPId,
	grabUserIdFromAuthId,
	throwBadRequestError,
	throwNotFoundError,
	throwRateLimitError,
	throwUnauthorizedError,
	withPresignedUrl,
} from "@/helpers";
import { isAdult } from "@/helpers/audience.helper";
import type { IAuthData } from "@/interfaces";
import { userCredentials } from "@/models/user.credential.model";
import { instructorProfiles } from "@/modules/instructor/instructor.model";
import { NotificationService } from "@/modules/notifications/notification.service";
import { parentProfiles } from "@/modules/parent/parent.model";
import { studentProfiles } from "@/modules/student/student.model";
import { SessionRegistryService } from "@/modules/user/session-registry.service";
import { users } from "@/modules/user/user.model";
import { UserRepository } from "@/modules/user/user.repository";
import { user_roles } from "@/modules/user/user-role.model";
import { UserRoleRepository } from "@/modules/user/user-role.repository";
import {
	CacheService,
	EmailQueueService,
	EncryptionService,
	JwtService,
} from "@/services";
import type { ILoginDataWithMetadata, ISignupDataWithMetadata } from "@/shared";

export class AuthService {
	private static instance: AuthService;

	private readonly emailQueueService: EmailQueueService;
	private readonly jwtService: JwtService;
	private readonly encryptionService: EncryptionService;
	private readonly cacheService: CacheService;
	private readonly userRepo: UserRepository;
	private readonly userRoleRepo: UserRoleRepository;

	static getInstance(): AuthService {
		if (!this.instance) {
			this.instance = new AuthService();
		}
		return this.instance;
	}

	constructor() {
		this.cacheService = CacheService.getInstance();
		this.emailQueueService = EmailQueueService.getInstance();
		this.jwtService = JwtService.getInstance();
		this.encryptionService = EncryptionService.getInstance();
		this.userRepo = UserRepository.getInstance();
		this.userRoleRepo = UserRoleRepository.getInstance();
	}

	signup = async (data: ISignupDataWithMetadata) => {
		/* @info - Email uniqueness is case-insensitive (migration 0020);
		 * normalize here or Test@mail.com and test@mail.com become two accounts. */
		const email = data.email.toLowerCase();

		const existing = await this.userRepo.findOne(eq(users.email, email));
		if (existing) throwBadRequestError("Email already exists");

		const authId = generateAuthId();
		const otpId = generateOTPId();
		const otp = generateOTP();

		const cacheData = {
			authId,
			otpId,
			firstName: data.firstName,
			lastName: data.lastName,
			email,
			action: JwtAction.VERIFY_EMAIL,
			role: data.role,
			password: this.encryptionService.encrypt(data.password),
		};

		await Promise.all([
			this.cacheService.set(authId, cacheData, TTL.IN_30_MINUTES),
			this.cacheService.set(
				otpId,
				{ otp: this.encryptionService.encrypt(otp) },
				TTL.IN_30_MINUTES,
			),
		]);

		this.emailQueueService.add(EmailJobNames.VERIFY_OTP as any, {
			message: {
				to: email,
				subject: "Verify your email",
			},
			template: "verify-otp" as any,
			locals: {
				otp,
				name: data.firstName,
				expiryMinutes: TTL.IN_30_MINUTES / 60,
				timestamp: new Date().toISOString(),
				ipAddress: data.ipAddress,
				location: data.location,
				device: data.userAgent,
			},
		});

		const token = this.jwtService.generateToken(authId);
		return { token };
	};

	/**
	 * @info - Origin-locked accounts: an OAuth-created user must sign in with
	 * the provider, never email/password or OTP. Names the provider in the
	 * error so the user knows which button to press.
	 */
	private async oauthProviderName(userId: number): Promise<string | null> {
		const cred = await new RelationalRepository(userCredentials).findOne(
			eq(userCredentials.userId, userId),
		);
		if (!cred) return null;
		return cred.provider === "facebook" ? "Facebook" : "Google";
	}

	login = async (data: ILoginDataWithMetadata) => {
		const { password, loginType } = data;
		/* @info - One identifier field accepts an email or a username (spec D14). Normalized to
		 *  lowercase: emails are stored lowercase since migration 0020 and usernames since 0045. */
		const rawIdentifier = (data.identifier ?? data.email ?? "")
			.trim()
			.toLowerCase();
		const email = rawIdentifier;
		const username = rawIdentifier.includes("@") ? null : rawIdentifier;

		/* @info - Per-identifier and per-IP budgets. The identifier budget is keyed on what the
		 *  caller typed, whether or not a user has it, so a lock never discloses existence. */
		const failKey = `auth:fail:u:${rawIdentifier}`;
		const ipFailKey = `auth:fail:ip:${data.ipAddress ?? "unknown"}`;
		const lockKey = `auth:lock:u:${rawIdentifier}`;
		const LOCKED = "Too many attempts. Try again in a few minutes.";

		if (await this.cacheService.get(lockKey)) throwRateLimitError(LOCKED);
		const ipFailures = Number((await this.cacheService.get(ipFailKey)) ?? 0);
		if (ipFailures >= 20) throwRateLimitError(LOCKED);

		/* @info - One message for every failure, so a login cannot be used to learn whether a
		 *  username or an address exists. */
		const fail = async (): Promise<never> => {
			const identifierFailures = await this.cacheService.incrBy(
				failKey,
				1,
				TTL.IN_15_MINUTES,
			);
			const fromIp = await this.cacheService.incrBy(
				ipFailKey,
				1,
				TTL.IN_15_MINUTES,
			);

			if (identifierFailures >= 5) {
				await this.cacheService.set(lockKey, true, TTL.IN_15_MINUTES);
			}

			/* @info - Slower before it stops: a typo costs one normal attempt, a script pays for
			 *  every guess. Server-side so a client cannot skip it. */
			const delay =
				identifierFailures >= 2
					? Math.min(250 * 2 ** (identifierFailures - 2), 1000)
					: 0;
			if (delay > 0) {
				await new Promise((resolve) => setTimeout(resolve, delay));
			}

			if (fromIp >= 20) throwRateLimitError(LOCKED);
			return throwUnauthorizedError("Invalid email or password");
		};

		const user = username
			? (await this.userRepo.findMany(eq(users.username, username)))[0]
			: await this.userRepo.findOne(eq(users.email, email));
		if (!user) return fail();

		const userAny = user as any;
		if (userAny.deletedAt) return fail();
		if (userAny.suspendedAt)
			throwUnauthorizedError("This account is suspended. Contact support.");

		/* @info - Passwordless OTP login: email a code, verify via /verify-email (AUTHENTICATE) */
		if (loginType === AuthLoginTypes.OTP) {
			const provider = await this.oauthProviderName(user!.id);
			if (provider) {
				throwUnauthorizedError(
					`This account uses ${provider} to sign in. Please continue with that button instead.`,
				);
			}
			if (!userAny.passwordHash) return fail();

			const authId = generateAuthId(user!.id.toString());
			const otpId = generateOTPId();
			const otp = generateOTP();

			const cacheData = {
				authId,
				otpId,
				firstName: userAny.firstName,
				lastName: userAny.lastName,
				email: userAny.email,
				action: JwtAction.AUTHENTICATE,
				userType: "student",
			};

			await Promise.all([
				this.cacheService.set(authId, cacheData, TTL.IN_30_MINUTES),
				this.cacheService.set(
					otpId,
					{ otp: this.encryptionService.encrypt(otp) },
					TTL.IN_30_MINUTES,
				),
			]);

			this.emailQueueService.add(EmailJobNames.VERIFY_OTP as any, {
				message: { to: email, subject: "Your Hive login code" },
				template: "verify-otp" as any,
				locals: {
					otp,
					name: userAny.firstName,
					expiryMinutes: TTL.IN_30_MINUTES / 60,
					timestamp: new Date().toISOString(),
					ipAddress: data.ipAddress,
					location: data.location,
					device: data.userAgent,
				},
			});

			const token = this.jwtService.generateToken(authId);
			return { message: "Login code sent", token };
		}

		if (!userAny.passwordHash) {
			const provider = await this.oauthProviderName(user!.id);
			/* @info - Named provider when a credential row exists. No credential
			 * row + no password is NOT an OAuth account (could be OTP-created or
			 * a missing row), so stay silent like the not-found case. */
			if (provider) {
				throwUnauthorizedError(
					`This account uses ${provider} to sign in. Please continue with that button instead.`,
				);
			}
			return fail();
		}

		const isPasswordValid = await this.encryptionService.compare(
			password,
			userAny.passwordHash,
		);
		if (!isPasswordValid) return fail();

		const authId = generateAuthId(user!.id.toString());

		/* Get user's roles for the JWT — may be empty for new users who haven't picked a role */
		const userRoles = await this.userRoleRepo.findMany(
			eq(user_roles.userId, user!.id),
		);
		const primaryRole = userRoles[0]?.role ?? "";

		const {
			passwordHash: _,
			deleted_at: __,
			hash: ___,
			...sanitized
		} = userAny;

		await this.cacheService.set(
			authId,
			{ ...sanitized, roles: userRoles.map((r) => r.role) },
			TTL.IN_30_MINUTES,
		);

		await this.userRepo.update(user!.id, {
			lastLoginAt: new Date(),
		} as any);

		/* @info - The 18th birthday handover (spec "Turning 18"): the notice is delivered on the
		 *  first login after the birthday, once, because there is no scheduled job for it yet and
		 *  the column is the record that it happened. Fire-and-forget, like every notification. */
		await this.announceAdulthood(userAny).catch(() => {});

		const authenticatedUser = generateAuthenticatedData(sanitized);
		const tokens = await generateAuthTokens(authId, primaryRole);

		/* @info - Session registry metadata (best-effort) */
		try {
			const { refreshId } = this.jwtService.verifyToken(tokens.refreshToken);
			if (refreshId) {
				await SessionRegistryService.getInstance().register(refreshId, {
					userAgent: data.userAgent,
					ipAddress: data.ipAddress,
					location: data.location,
				});
			}
		} catch {
			/* registry never blocks login */
		}

		return {
			message: "Login successful",
			user: await withPresignedUrl<any>(
				{
					...authenticatedUser,
					roles: userRoles.map((r) => r.role),
				},
				"avatarUrl",
			),
			...tokens,
		};
	};

	/**
	 * @info - Runs once per account. `adulthood_notified_at` is the guard and the record, so a
	 *  second login finds it set and stays quiet. A managed account also stops being managed
	 *  here: the flag is cleared so nothing downstream reads it as a child's account again.
	 */
	private announceAdulthood = async (user: any) => {
		if (!user?.dateOfBirth) return;
		if (!isAdult(user.dateOfBirth)) return;
		if (user.adulthoodNotifiedAt) return;

		await this.userRepo.update(user.id, {
			adulthoodNotifiedAt: new Date(),
			/* @info - A guardian-created account becomes an ordinary account at 18. */
			accountType: "standard",
			mustChangePassword: false,
		} as any);

		void NotificationService.getInstance().notify(
			user.id,
			NotificationType.SYSTEM,
			"Your Hive account is yours",
			"You are 18 now, so you control this account. You can remove a linked parent in Settings, and set your own password.",
			{ kind: "adulthood" },
		);
	};

	refresh = async (refreshToken: string) => {
		const { authId, refreshId, userType } =
			this.jwtService.verifyToken(refreshToken);
		if (!refreshId) throwUnauthorizedError("Invalid refresh token.");

		const exists = await this.cacheService.redis.exists(refreshId);
		if (!exists) {
			/* @info - Rotation grace window: refresh tokens rotate on every
			 * call, so a concurrent refresh (session route + parallel 401s,
			 * second tab) can consume the token a moment before this request.
			 * The consumed id is mapped to its successor for ~45s — hand the
			 * successor back instead of killing the session. Only a token
			 * whose successor is ALSO gone (really expired / logged out)
			 * reaches the expired error below. */
			const rotated = await this.cacheService.redis.get(`rotated:${refreshId}`);
			if (rotated) {
				const mapped = JSON.parse(rotated) as {
					refreshToken: string;
					authId: string;
				};
				const accessToken = this.jwtService.generateToken(
					mapped.authId ?? authId,
				);
				return { accessToken, refreshToken: mapped.refreshToken };
			}

			/* @info - Suspended users' tokens are revoked; tell them apart
			 * from a plain expired session so the client can show the notice. */
			const userId = grabUserIdFromAuthId(refreshId);
			if (userId) {
				const marker = await this.cacheService.redis.get(`suspended:${userId}`);
				if (marker) {
					throwUnauthorizedError("This account is suspended. Contact support.");
				}
			}
			throwBadRequestError("Refresh token expired.");
		}

		await this.cacheService.delete(refreshId);

		let userData = await this.cacheService.get<IAuthData>(authId);

		if (!userData) {
			const userId = grabUserIdFromAuthId(authId);
			const user = await this.userRepo.findById(Number(userId));
			if (!user) throwUnauthorizedError("User not found.");

			const { passwordHash: _, deleted_at: __, ...sanitized } = user as any;
			userData = {
				...generateAuthenticatedData(sanitized),
				authId,
				action: JwtAction.AUTHENTICATE,
			} as IAuthData;

			await this.cacheService.set(authId, userData, TTL.IN_30_MINUTES);
		}

		const tokens = await generateAuthTokens(authId, userType ?? "");

		/* @info - Remember the successor so a racing stale refresh can heal
		 * within the window (45s > any realistic rotation race) */
		await this.cacheService.redis.set(
			`rotated:${refreshId}`,
			JSON.stringify({
				refreshToken: tokens.refreshToken,
				authId,
			}),
			"EX",
			45,
		);

		/* @info - Carry the session metadata forward (no new GeoIP lookup) */
		try {
			const { refreshId: newRefreshId } = this.jwtService.verifyToken(
				tokens.refreshToken,
			);
			if (newRefreshId) {
				await SessionRegistryService.getInstance().copyOnRotate(
					refreshId,
					newRefreshId,
				);
			}
		} catch {
			/* best-effort */
		}

		return tokens;
	};

	logout = async (refreshToken: string) => {
		const { refreshId, authId } = this.jwtService.verifyToken(refreshToken);
		if (refreshId) {
			await this.cacheService.deleteMany([refreshId, authId]);
		}
	};

	logoutAll = async (refreshToken: string) => {
		const { refreshId, authId } = this.jwtService.verifyToken(refreshToken);
		if (!refreshId) return;

		const userId = grabUserIdFromAuthId(authId);
		const patterns = [`refresh:${userId}-*`, `auth:${userId}-*`];

		for (const pattern of patterns) {
			let cursor = "0";
			do {
				const [nextCursor, keys] = await this.cacheService.redis.scan(
					cursor,
					"MATCH",
					pattern,
					"COUNT",
					100,
				);
				cursor = nextCursor;
				if (keys.length > 0) {
					await this.cacheService.redis.del(...keys);
				}
			} while (cursor !== "0");
		}
	};

	/** @info - Real resend: fresh OTP + fresh Redis entries + a new email job.
	 * The old OTP is invalidated by swapping the otpId the auth cache points at. */
	resendOtp = async (data: IAuthData) => {
		const otpId = generateOTPId();
		const otp = generateOTP();

		await Promise.all([
			this.cacheService.set(data.authId, { ...data, otpId }, TTL.IN_30_MINUTES),
			this.cacheService.set(
				otpId,
				{ otp: this.encryptionService.encrypt(otp) },
				TTL.IN_30_MINUTES,
			),
		]);

		this.emailQueueService.add(EmailJobNames.VERIFY_OTP as any, {
			message: {
				to: data.email!,
				subject: "Verify your email",
			},
			template: "verify-otp" as any,
			locals: {
				otp,
				name: data.firstName ?? "",
				expiryMinutes: TTL.IN_30_MINUTES / 60,
				timestamp: new Date().toISOString(),
				ipAddress: "resend",
				location: "Unknown Location",
				device: "web",
			},
		});

		return { token: this.jwtService.generateToken(data.authId) };
	};

	verifyEmail = async (data: IAuthData, otpCode: string) => {
		const { authId, otpId, action, ...rest } = data;

		if (!action) throwBadRequestError("Invalid request action.");

		const cachedOtp = (await this.cacheService.get(otpId!)) as { otp: string };
		if (!cachedOtp)
			throwBadRequestError("Invalid or expired verification link.");

		if (this.encryptionService.decrypt(cachedOtp.otp) !== otpCode) {
			throwBadRequestError("Invalid code. Please try again.");
		}

		let user: any = null;
		/* @info - Real roles for OTP/AUTHENTICATE logins (drives the dashboard redirect + JWT claim) */
		let userRoles: Array<{ role: string }> = [];

		if (action === JwtAction.VERIFY_EMAIL) {
			const { firstName, lastName } = rest;
			const email = String((rest as any).email || "").toLowerCase();
			const role = (rest as any).role;
			const decryptedPassword = this.encryptionService.decrypt(
				(rest as any).password!,
			);
			const hashedPassword =
				await this.encryptionService.hash(decryptedPassword);

			/* Create user + assign their chosen role */
			user = await this.userRepo.create({
				firstName,
				lastName,
				email,
				passwordHash: hashedPassword,
				emailVerified: true,
				emailVerifiedAt: new Date(),
			} as any);

			await this.userRoleRepo.create({
				userId: user.id,
				role,
			} as any);

			/* Seed the profile row for the chosen role */
			if (role === "instructor") {
				await new RelationalRepository(instructorProfiles).create({
					userId: user.id,
				} as any);
			} else if (role === "student") {
				await new RelationalRepository(studentProfiles).create({
					userId: user.id,
				} as any);
			} else if (role === "parent") {
				await new RelationalRepository(parentProfiles).create({
					userId: user.id,
				} as any);
			}
		} else if (action === JwtAction.AUTHENTICATE) {
			user = await this.userRepo.findOne(
				eq(users.email, String((rest as any).email || "").toLowerCase()),
			);
			if (user) {
				/* @info - OTP login on an OAuth-created account is blocked (origin-locked) */
				const provider = await this.oauthProviderName(user.id);
				if (provider) {
					throwBadRequestError(
						`This account uses ${provider} to sign in. Please continue with that button instead.`,
					);
				}
				userRoles = await this.userRoleRepo.findMany(
					eq(user_roles.userId, user.id),
				);
				user = await this.userRepo.update(user.id, {
					lastLoginAt: new Date(),
				});
			}
		} else if (action === JwtAction.FORGOT_PASSWORD) {
			const { email } = rest as any;
			const foundUser = await this.userRepo.findOne(
				eq(users.email, String(email || "").toLowerCase()),
			);
			if (!foundUser) throwNotFoundError("User not found.");
			user = foundUser;

			const newAuthId = generateAuthId(user.id.toString());
			const accessToken = this.jwtService.generateToken(newAuthId);

			await this.cacheService.deleteMany([otpId!, authId]);
			await this.cacheService.set(
				newAuthId,
				{
					...generateAuthenticatedData(user),
					authId: newAuthId,
					action: JwtAction.FORGOT_PASSWORD,
				},
				TTL.IN_30_MINUTES,
			);

			return { accessToken };
		} else {
			throwBadRequestError("Invalid verification action.");
		}

		if (!user) throwBadRequestError("User not found.");

		const userAny = user as any;
		const { passwordHash: _, deleted_at: __, ...sanitized } = userAny;
		const authenticatedUser = generateAuthenticatedData(sanitized);

		if (action === JwtAction.VERIFY_EMAIL) {
			this.emailQueueService.add(EmailJobNames.WELCOME as any, {
				message: {
					to: (authenticatedUser as any).email,
					subject: "Welcome to Hive! 🐝",
				},
				template: "welcome" as any,
				locals: {
					name: (authenticatedUser as any).firstName,
					dashboardUrl: `${config.siteUrl}/dashboard`,
				},
			});
		}

		const newAuthId = generateAuthId(user.id.toString());

		await this.cacheService.deleteMany([otpId!, authId]);
		await this.cacheService.set(
			newAuthId,
			authenticatedUser,
			TTL.IN_30_MINUTES,
		);

		const tokens = await generateAuthTokens(
			newAuthId,
			action === JwtAction.AUTHENTICATE
				? (userRoles[0]?.role ?? "")
				: ((rest as any).role ?? ""),
		);

		return {
			user: await withPresignedUrl<any>(
				{
					...authenticatedUser,
					...(action === JwtAction.AUTHENTICATE && {
						roles: userRoles.map((r) => r.role),
					}),
				},
				"avatarUrl",
			),
			...tokens,
		};
	};

	forgotPassword = async (
		email: string,
		metadata: { ipAddress: string; location: string; userAgent: string },
	) => {
		/* @info - Normalize: stored emails are lowercase (migration 0020) */
		email = email.toLowerCase();
		const user = await this.userRepo.findOne(eq(users.email, email));
		if (!user) throwNotFoundError("No account found with this email.");

		const authId = generateAuthId(user!.id.toString());
		const otpId = generateOTPId(user!.id.toString());
		const otp = generateOTP();

		const cacheData = {
			authId,
			otpId,
			email: user!.email,
			action: JwtAction.FORGOT_PASSWORD,
		};

		await Promise.all([
			this.cacheService.set(authId, cacheData, TTL.IN_30_MINUTES),
			this.cacheService.set(
				otpId,
				{ otp: this.encryptionService.encrypt(otp) },
				TTL.IN_30_MINUTES,
			),
		]);

		const mailbox = user!.email;
		if (!mailbox) {
			/* @info - A managed child has no mailbox: a guardian resets the password instead. */
			return throwBadRequestError(
				"This account has no email address. Ask your guardian to reset the password.",
			);
		}

		this.emailQueueService.add(EmailJobNames.RESET_PASSWORD as any, {
			message: {
				to: mailbox,
				subject: "Reset your password",
			},
			template: "reset-password" as any,
			locals: {
				otp,
				name: user!.firstName,
				expiryMinutes: TTL.IN_30_MINUTES / 60,
				timestamp: new Date().toISOString(),
				ipAddress: metadata.ipAddress,
				location: metadata.location,
				device: metadata.userAgent,
			},
		});

		const accessToken = this.jwtService.generateToken(authId);
		return { accessToken };
	};

	/**
	 * @info - Called after signup. User picks their first role.
	 *         Creates a user_roles row and the corresponding profile row.
	 */
	selectRole = async (authData: IAuthData, role: string) => {
		const userId = Number(authData.id);

		/* Check user exists */
		const user = await this.userRepo.findById(userId);
		if (!user) throwNotFoundError("User not found.");

		/* Check role not already assigned — one role per user, locked */
		const existing = await this.userRoleRepo.findMany(
			eq(user_roles.userId, userId),
		);
		if (existing.length > 0) {
			throwBadRequestError(
				"A role is already assigned to this account. Each user is locked to one role.",
			);
		}

		/* Create user_roles row */
		await this.userRoleRepo.create({
			userId,
			role,
		} as any);

		/* Create profile row for the role */
		if (role === "instructor") {
			await new RelationalRepository(instructorProfiles).create({
				userId,
			} as any);
		} else if (role === "student") {
			await new RelationalRepository(studentProfiles).create({ userId } as any);
		} else if (role === "parent") {
			await new RelationalRepository(parentProfiles).create({ userId } as any);
		}

		/* Refresh the roles list */
		const roles = await this.userRoleRepo.findMany(
			eq(user_roles.userId, userId),
		);

		/* @info - Update the live session cache: the JWT stays valid (same
		 * authId, now attached by the middleware) but the cached authData
		 * must carry the new role, or role-gated code keeps treating the
		 * user as roleless until the session expires. */
		const fresh = (await this.userRepo.findById(userId)) as any;
		if (fresh && authData.authId) {
			const {
				passwordHash: _,
				deleted_at: __,
				hash: ___,
				...sanitized
			} = fresh;
			await this.cacheService.set(
				authData.authId,
				{
					...sanitized,
					roles: roles.map((r) => r.role),
					isAuthenticated: true,
				},
				TTL.IN_30_MINUTES,
			);
		}

		return {
			roles: roles.map((r) => r.role),
		};
	};

	private invalidateAllTokens = async (userId: string) => {
		const patterns = [`refresh:${userId}-*`, `auth:${userId}-*`];

		for (const pattern of patterns) {
			let cursor = "0";
			do {
				const [nextCursor, keys] = await this.cacheService.redis.scan(
					cursor,
					"MATCH",
					pattern,
					"COUNT",
					100,
				);
				cursor = nextCursor;
				if (keys.length > 0) {
					await this.cacheService.redis.del(...keys);
				}
			} while (cursor !== "0");
		}
	};

	resetPassword = async (authData: IAuthData, newPassword: string) => {
		const user = await this.userRepo.findById(Number(authData.id));
		if (!user) throwNotFoundError("User not found.");

		const hashedPassword = await this.encryptionService.hash(newPassword);
		await this.userRepo.update(user!.id, {
			passwordHash: hashedPassword,
			passwordChangedAt: new Date(),
		} as any);

		this.invalidateAllTokens(user!.id.toString());
	};

	me = async (authData: IAuthData) => {
		const user = await this.userRepo.findById(Number(authData.id));
		if (!user) throwNotFoundError("User not found.");

		const roles = await this.userRoleRepo.findMany(
			eq(user_roles.userId, user!.id),
		);

		const { passwordHash: _, deleted_at: __, ...sanitized } = user! as any;

		return withPresignedUrl<any>(
			{
				...sanitized,
				roles: roles.map((r) => r.role),
			},
			"avatarUrl",
		);
	};
}
