import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { google } from "googleapis";
import { config } from "@/config/config";
import { TTL } from "@/constants/ttl.constant";
import { getDb } from "@/db/postgres.db";
import { throwBadRequestError } from "@/helpers/errors/throw-errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { userCredentials } from "@/models/user.credential.model";
import { CacheService } from "@/services/cache.service";

/**
 * @info - The Drive consent is its own provider row, beside the `google` login row.
 * It is deliberately NOT in `AuthMethods`: that enum drives sign-in, and adding a
 * member there would demand a "sign in with google-drive" service.
 */
const PROVIDER = "google-drive" as unknown as "google";
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const STATE_PREFIX = "google-drive:state:";

export const GoogleDriveMessages = {
	NOT_CONNECTED:
		"Connect Google Drive first: Hive can only copy files you pick there.",
	RECONNECT: "Google Drive access was revoked. Reconnect it and try again.",
	BAD_STATE: "That Google Drive link has expired. Start the connection again.",
	NOT_CONFIGURED: "Google Drive is not configured on this server.",
};

export interface DriveTokens {
	accessToken: string;
	refreshToken?: string;
	expiryDate?: string;
	scope?: string;
}

/** @info - A token is refreshed a minute early so it cannot expire mid-request. */
export const needsRefresh = (expiryDate?: string, now = Date.now()) => {
	if (!expiryDate) return false;
	const expiry = Date.parse(expiryDate);
	if (Number.isNaN(expiry)) return true;
	return expiry - now < 60_000;
};

type Tokens = {
	accessToken: string;
	refreshToken?: string;
	idToken?: string;
	expiryDate?: string;
	scope?: string;
	tokenType?: string;
};

export class GoogleDriveService {
	private static instance: GoogleDriveService;

	static getInstance(): GoogleDriveService {
		if (!this.instance) this.instance = new GoogleDriveService();
		return this.instance;
	}

	private get redirectUri() {
		return config.googleDriveRedirectUri;
	}

	private oauthClient() {
		const clientId = config.google.clientId;
		const clientSecret = config.google.clientSecret;
		if (!clientId || !clientSecret) {
			throwBadRequestError(GoogleDriveMessages.NOT_CONFIGURED);
		}
		return new google.auth.OAuth2(clientId, clientSecret, this.redirectUri);
	}

	/**
	 * @info - The state is a random key in Redis for ten minutes, mapped to the user
	 * it was issued for. It is single use and reveals nothing, unlike the login
	 * flow's base64 of the role.
	 */
	connectUrl = async (userId: number) => {
		const state = randomBytes(24).toString("hex");
		await CacheService.getInstance().set(
			`${STATE_PREFIX}${state}`,
			userId,
			TTL.IN_10_MINUTES,
		);

		return this.oauthClient().generateAuthUrl({
			access_type: "offline",
			prompt: "consent",
			include_granted_scopes: true,
			scope: [SCOPE],
			state,
		});
	};

	consumeState = async (state: string) => {
		const cache = CacheService.getInstance();
		const key = `${STATE_PREFIX}${state}`;
		const userId = await cache.get<number>(key);
		if (!userId) throwBadRequestError(GoogleDriveMessages.BAD_STATE);
		await cache.delete(key);
		return Number(userId);
	};

	/** @info - Called by the callback with the code Google returned. */
	exchangeCode = async (code: string) => {
		const client = this.oauthClient();
		const { tokens } = await client.getToken(code);
		client.setCredentials(tokens as any);

		const profile = await google
			.oauth2({ version: "v2", auth: client as any })
			.userinfo.get();

		return {
			accountId: profile.data.id ?? profile.data.email ?? "unknown",
			tokens: {
				accessToken: tokens.access_token ?? "",
				refreshToken: tokens.refresh_token ?? undefined,
				expiryDate: tokens.expiry_date
					? new Date(tokens.expiry_date).toISOString()
					: undefined,
				scope: tokens.scope ?? SCOPE,
			} satisfies DriveTokens,
		};
	};

	/**
	 * @info - One row per user, and connecting a different account replaces it.
	 * Uniqueness is (user_id, provider) for this provider (migration 0039), so two
	 * Hive users may hand Hive the same Google account without colliding.
	 */
	storeTokens = async (
		userId: number,
		role: string,
		accountId: string,
		tokens: DriveTokens,
	) => {
		const db = getDb();
		const payload = { ...tokens, tokenType: "Bearer" };

		await db
			.delete(userCredentials)
			.where(
				and(
					eq(userCredentials.userId, userId),
					eq(userCredentials.provider, PROVIDER),
				),
			);

		await db.insert(userCredentials).values({
			userId,
			role: role as any,
			provider: PROVIDER,
			providerAccountId: accountId,
			tokens: payload,
		});
	};

	status = async (userId: number) => {
		const rows = await getDb()
			.select({ tokens: userCredentials.tokens })
			.from(userCredentials)
			.where(
				and(
					eq(userCredentials.userId, userId),
					eq(userCredentials.provider, PROVIDER),
				),
			)
			.limit(1);

		return { connected: Boolean(rows[0]?.tokens?.refreshToken) };
	};

	/**
	 * @info - The one way a job gets a working token. `refresh` is injected so the
	 * rules below can be tested without calling Google.
	 */
	accessTokenFor = async (
		userId: number,
		refresh: (refreshToken: string) => Promise<DriveTokens> = this
			.refreshWithGoogle,
	): Promise<string> => {
		const rows = await getDb()
			.select({ tokens: userCredentials.tokens })
			.from(userCredentials)
			.where(
				and(
					eq(userCredentials.userId, userId),
					eq(userCredentials.provider, PROVIDER),
				),
			)
			.limit(1);

		const stored: Tokens | undefined = rows[0]?.tokens as Tokens | undefined;
		const current: string = stored?.accessToken ?? "";
		if (!current.trim()) {
			throwBadRequestError(GoogleDriveMessages.NOT_CONNECTED);
		}

		if (!needsRefresh(stored?.expiryDate)) return current;

		const refreshToken = stored?.refreshToken ?? "";
		if (!refreshToken) {
			await this.markDisconnected(userId);
			throwBadRequestError(GoogleDriveMessages.RECONNECT);
		}

		try {
			const fresh = await refresh(refreshToken);
			await this.storeTokens(
				userId,
				"instructor",
				await this.accountIdOf(userId),
				{
					/* @info - Google only returns a refresh token when it rotates one;
					 * keep the stored one otherwise or the next refresh fails. `...fresh`
					 * goes first so the kept values win. */
					...fresh,
					refreshToken: fresh.refreshToken || refreshToken,
					scope: stored?.scope ?? SCOPE,
				},
			);
			return fresh.accessToken;
		} catch (err: any) {
			if (isInvalidGrant(err)) {
				await this.markDisconnected(userId);
				throwBadRequestError(GoogleDriveMessages.RECONNECT);
			}
			throw err;
		}
	};

	private accountIdOf = async (userId: number) => {
		const rows = await getDb()
			.select({ accountId: userCredentials.providerAccountId })
			.from(userCredentials)
			.where(
				and(
					eq(userCredentials.userId, userId),
					eq(userCredentials.provider, PROVIDER),
				),
			)
			.limit(1);
		return rows[0]?.accountId ?? "unknown";
	};

	/** @info - Revoked or expired grant: the row stays but loses its refresh token,
	 * which is what `status` reads, so the drawer goes back to "Connect". */
	private markDisconnected = async (userId: number) => {
		await getDb()
			.update(userCredentials)
			.set({ tokens: {} as Tokens, updatedAt: new Date() })
			.where(
				and(
					eq(userCredentials.userId, userId),
					eq(userCredentials.provider, PROVIDER),
				),
			);
	};

	private refreshWithGoogle = async (refreshToken: string) => {
		const client = this.oauthClient();
		client.setCredentials({ refresh_token: refreshToken });
		const { credentials } = await client.refreshAccessToken();
		return {
			accessToken: credentials.access_token ?? "",
			refreshToken: credentials.refresh_token ?? undefined,
			expiryDate: credentials.expiry_date
				? new Date(credentials.expiry_date).toISOString()
				: undefined,
		} satisfies DriveTokens;
	};

	/** @info - The Drive client a job uses. Never logged, never returned. */
	driveFor = (accessToken: string) => {
		const client = this.oauthClient();
		client.setCredentials({ access_token: accessToken });
		return google.drive({ version: "v3", auth: client as any });
	};

	authDataOf = (authData: IAuthData) => Number(authData.id);
}

const isInvalidGrant = (err: any) => {
	const data = err?.response?.data;
	return (
		data?.error === "invalid_grant" ||
		err?.message === "invalid_grant" ||
		String(data?.error_description ?? "").includes("expired or revoked")
	);
};
