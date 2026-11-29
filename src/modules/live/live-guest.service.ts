import { createHash } from "node:crypto";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { AccessToken } from "livekit-server-sdk";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { LiveGuestStatus } from "@/enums";
import {
	throwBadRequestError,
	throwForbiddenError,
	throwNotFoundError,
	throwRateLimitError,
} from "@/helpers/errors/throw-errors";
import { CacheService } from "@/services/cache.service";
import { EncryptionService } from "@/services/encryption.service";
import { type LiveGuest, liveSessionGuests } from "./live-guest.model";
import { type LiveSession, liveSessions } from "./live-session.model";
import { LiveSessionService, roomNameForSession } from "./live-session.service";
import {
	signGuestTicket,
	verifyGuestTicket,
	verifyInviteToken,
} from "./live-ticket";

/**
 * @info - The public half of the guest door (spec 2026-11-29-live-guest-join, T4).
 *
 * This is the only place in the app that answers without a Hive account, so three
 * rules are absolute here:
 *
 * 1. Every refusal a stranger can cause reads the same (D14). The message does not
 *    say whether the code existed, the passcode was right, or the class had ended.
 * 2. Rate limits count **failures only** and a correct pair always passes (D15). One
 *    attacker must not be able to lock a class out of its own door.
 * 3. A guest is `guest-<id>` with no admin and no record grant (D6). Nothing in this
 *    file can write to the session, the roster or the recording.
 */

const DOOR_REFUSED =
	"That code or passcode is not right, or the class is not open.";
const DEVICE_BANNED = "You cannot rejoin this class.";
/** @info - Bans and device links live as long as a class plausibly does. */
const DEVICE_TTL_SECONDS = 24 * 60 * 60;
const LOBBIES_TOO_MANY = "Too many attempts. Wait a minute and try again.";
const TICKET_REFUSED = "This join link is no longer valid.";

/** @info - Ten failures per ten minutes per address. */
const IP_FAILURE_LIMIT = 10;
/** @info - Thirty failures per code, so typos across a class cannot be unlimited
 *  while a valid passcode is still never blocked by this counter. */
const CODE_FAILURE_LIMIT = 30;
const FAILURE_WINDOW_SECONDS = 10 * 60;

/** @info - A guest keeps the same token lifetime students get. The room page and the
 *  lobby use one number so a rejoin mid-class behaves the same for everyone. */
const GUEST_TOKEN_TTL_SECONDS = 2 * 60 * 60;

/** @info - A waiting guest whose poll is older than this leaves the host's queue (D20). */
const LOBBY_FRESH_SECONDS = 30;

const RECORDING_NOTICE = "This class may be recorded.";

export interface JoinInput {
	code?: string;
	passcode?: string;
	invite?: string;
	name: string;
	deviceId?: string;
}

export interface JoinResult {
	ticket: string;
	status: "waiting" | "admitted";
	sessionId: number;
	title: string;
	startsAt: Date | null;
	hostName: string | null;
	notice: string;
	pollAfterSeconds?: number;
	token?: string;
	url?: string;
	expiresIn?: number;
}

export interface LobbyPoll {
	status: "waiting" | "admitted" | "denied" | "ended";
	sessionId: number;
	title: string;
	startsAt: Date | null;
	notice: string;
	token?: string;
	url?: string;
	expiresIn?: number;
}

export class LiveGuestService {
	private static instance: LiveGuestService;
	private readonly sessions = LiveSessionService.getInstance();

	static getInstance(): LiveGuestService {
		if (!this.instance) this.instance = new LiveGuestService();
		return this.instance;
	}

	/* ── Rate limits (failures only) ─────────────────────────────────── */

	/* ── Device bans (L5) ─────────────────────────────────────────────── */

	private redis = () => CacheService.getInstance().getRedisClient();

	/** @info - Never store the raw id: hash it per session, so one device's ids are not
	 *  linkable across classes and a Redis dump holds nothing a browser could replay. */
	private deviceHash = (sessionId: number, deviceId: string): string =>
		createHash("sha256").update(`${sessionId}:${deviceId}`).digest("hex");

	private banKey = (sessionId: number) =>
		`live:ban:device:${roomNameForSession(sessionId)}`;

	private guestDeviceKey = (sessionId: number, guestId: number) =>
		`live:guest:device:${roomNameForSession(sessionId)}:${guestId}`;

	/** @info - Called when a guest is denied or removed: their device may not knock again
	 *  for this class. Best effort: a guest who sent no device id cannot be matched. */
	banGuestDevice = async (sessionId: number, guestId: number): Promise<void> => {
		const hash = await this.redis().get(this.guestDeviceKey(sessionId, guestId));
		if (!hash) return;
		await this.redis().sadd(this.banKey(sessionId), hash);
		await this.redis().expire(this.banKey(sessionId), DEVICE_TTL_SECONDS);
	};

	/** @info - "Let back in" must also lift the device ban, or the host's undo would never
	 *  let the person knock again. */
	unbanGuestDevice = async (sessionId: number, guestId: number): Promise<void> => {
		const hash = await this.redis().get(this.guestDeviceKey(sessionId, guestId));
		if (hash) await this.redis().srem(this.banKey(sessionId), hash);
	};

	/** @info - A removal lasts as long as the class does, like the room's deny list. */
	clearBans = async (sessionId: number): Promise<void> => {
		await this.redis().del(this.banKey(sessionId));
	};

	private keys = (ip: string, code?: string) => ({
		ip: `liv:join:ip:${ip}`,
		code: code ? `liv:join:code:${code}` : null,
	});

	/**
	 * @info - Called **after** a refusal was decided. Reading first and incrementing
	 * second is what keeps a correct passcode out of the counter's way: a success never
	 * reaches this method at all.
	 */
	private recordFailure = async (ip: string, code?: string): Promise<never> => {
		const cache = CacheService.getInstance();
		const keys = this.keys(ip, code);
		const byIp = await cache.incrBy(keys.ip, 1, FAILURE_WINDOW_SECONDS);
		const byCode = keys.code
			? await cache.incrBy(keys.code, 1, FAILURE_WINDOW_SECONDS)
			: 0;
		if (byIp > IP_FAILURE_LIMIT || byCode > CODE_FAILURE_LIMIT) {
			throwRateLimitError(LOBBIES_TOO_MANY);
		}
		return throwForbiddenError(DOOR_REFUSED);
	};

	/** @info - A success clears that address's failures, so one fat-fingered evening
	 *  does not follow a person into a later session. */
	private clearFailures = async (ip: string, code?: string): Promise<void> => {
		const cache = CacheService.getInstance();
		const keys = this.keys(ip, code);
		await cache.delete(keys.ip);
		if (keys.code) await cache.delete(keys.code);
	};

	/* ── Loading ─────────────────────────────────────────────────────── */

	private loadSession = async (sessionId: number): Promise<LiveSession> =>
		this.sessions.loadById(sessionId);

	private hostName = async (session: LiveSession): Promise<string | null> => {
		const db = getDb();
		const result = await db.execute(
			sql`SELECT trim(concat(first_name, ' ', coalesce(last_name, ''))) AS name
				FROM users WHERE id = ${session.hostId} LIMIT 1`,
		);
		const row = result.rows[0] as { name?: string } | undefined;
		return row?.name?.trim() || null;
	};

	private passcodeMatches = (session: LiveSession, given: string): boolean => {
		if (!session.passcodeEncrypted) return false;
		try {
			const expected = EncryptionService.getInstance().decrypt(
				session.passcodeEncrypted,
			);
			/* @info - Constant-time-ish compare: lengths first, then a plain walk that
			 * does not exit early on the first differing character. */
			if (expected.length !== given.length) return false;
			let diff = 0;
			for (let i = 0; i < expected.length; i += 1) {
				diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
			}
			return diff === 0;
		} catch {
			return false;
		}
	};

	/** @info - Which session this attempt claims to be for, without revealing whether
	 *  it exists: a failed lookup and a bad passcode take the same path. */
	private resolveTarget = async (
		input: JoinInput,
	): Promise<{ session: LiveSession | null; code?: string }> => {
		if (input.invite) {
			const verified = verifyInviteToken(input.invite);
			if (!verified) return { session: null };
			try {
				const session = await this.loadSession(verified.sessionId);
				/* @info - The version is the whole reason the token carries it: a rotation
				 * changes it, and every older link stops matching its own session. */
				if (session.passcodeVersion !== verified.passcodeVersion) {
					return { session: null };
				}
				return { session };
			} catch {
				return { session: null };
			}
		}

		const code = input.code ?? "";
		const db = getDb();
		const [session] = await db
			.select()
			.from(liveSessions)
			.where(
				and(
					eq(liveSessions.roomCode, code),
					sql`${liveSessions.deletedAt} IS NULL`,
				),
			)
			.limit(1);
		return { session: session ?? null, code };
	};

	private mintGuestToken = async (guest: LiveGuest) => {
		const roomName = roomNameForSession(guest.sessionId);
		const token = new AccessToken(
			config.livekit.apiKey,
			config.livekit.apiSecret,
			{
				identity: `guest-${guest.id}`,
				name: guest.displayName,
				/* @info - The roster reads this attribute to draw the Guest badge (D21),
				 * so no second request is needed to tell a guest from a student. */
				attributes: { role: "guest" },
				ttl: `${GUEST_TOKEN_TTL_SECONDS}s`,
			},
		);
		token.addGrant({
			room: roomName,
			roomJoin: true,
			canSubscribe: true,
			canPublish: true,
			canPublishData: true,
			canUpdateOwnMetadata: true,
			/* @info - Explicitly false, and no roomRecord at all: a guest talks. */
			roomAdmin: false,
		});
		return {
			token: await token.toJwt(),
			url: config.livekit.publicUrl,
			expiresIn: GUEST_TOKEN_TTL_SECONDS,
		};
	};

	private admittedShape = async (
		guest: LiveGuest,
		session: LiveSession,
		ticket: string,
	): Promise<JoinResult> => ({
		ticket,
		status: "admitted",
		sessionId: session.id,
		title: session.title,
		startsAt: session.startsAt,
		hostName: await this.hostName(session),
		notice: RECORDING_NOTICE,
		...(await this.mintGuestToken(guest)),
	});

	/* ── POST /live/join ─────────────────────────────────────────────── */

	join = async (input: JoinInput, ip: string): Promise<JoinResult> => {
		const { session, code } = await this.resolveTarget(input);

		const credentialsOk =
			session !== null &&
			(input.invite
				? true
				: this.passcodeMatches(session, (input.passcode ?? "").trim()));

		if (!session || !credentialsOk) {
			return this.recordFailure(ip, code);
		}

		const door = this.sessions.doorWindow(session);
		if (!door.open) return this.recordFailure(ip, code);

		/* @info - Valid code and passcode, so telling them plainly is not a leak. */
		const deviceHash = input.deviceId
			? this.deviceHash(session.id, input.deviceId)
			: null;
		if (
			deviceHash &&
			(await this.redis().sismember(this.banKey(session.id), deviceHash)) === 1
		) {
			return throwForbiddenError(DEVICE_BANNED);
		}

		await this.clearFailures(ip, code);

		const db = getDb();
		const [guest] = await db
			.insert(liveSessionGuests)
			.values({
				sessionId: session.id,
				displayName: input.name.trim().slice(0, 60),
				/* @info - No lobby where the host turned it off. */
				status: session.requiresApproval
					? LiveGuestStatus.WAITING
					: LiveGuestStatus.ADMITTED,
				decidedAt: session.requiresApproval ? null : new Date(),
			})
			.returning();
		if (!guest) return throwBadRequestError(DOOR_REFUSED);
		if (deviceHash) {
			await this.redis().set(
				this.guestDeviceKey(session.id, guest.id),
				deviceHash,
				"EX",
				DEVICE_TTL_SECONDS,
			);
		}

		const ticket = signGuestTicket(session.id, guest.id);

		if (!session.requiresApproval) {
			return this.admittedShape(guest, session, ticket);
		}

		return {
			ticket,
			status: "waiting",
			sessionId: session.id,
			title: session.title,
			startsAt: session.startsAt,
			hostName: await this.hostName(session),
			notice: RECORDING_NOTICE,
			pollAfterSeconds: 3,
		};
	};

	/* ── POST /live/join/poll ────────────────────────────────────────── */

	poll = async (ticket: string): Promise<LobbyPoll> => {
		const verified = verifyGuestTicket(ticket);
		if (!verified) return throwForbiddenError(TICKET_REFUSED);

		const db = getDb();
		const [guest] = await db
			.select()
			.from(liveSessionGuests)
			.where(
				and(
					eq(liveSessionGuests.id, verified.guestId),
					eq(liveSessionGuests.sessionId, verified.sessionId),
				),
			)
			.limit(1);
		if (!guest) return throwForbiddenError(TICKET_REFUSED);

		const session = await this.loadSession(guest.sessionId);

		/* @info - A poll is also the heartbeat the host's lobby list filters on. */
		await db
			.update(liveSessionGuests)
			.set({ lastSeenAt: new Date() })
			.where(eq(liveSessionGuests.id, guest.id));

		if (this.sessions.doorWindow(session).open === false) {
			return {
				status: "ended",
				sessionId: session.id,
				title: session.title,
				startsAt: session.startsAt,
				notice: RECORDING_NOTICE,
			};
		}

		if (guest.status === LiveGuestStatus.DENIED) {
			return {
				status: "denied",
				sessionId: session.id,
				title: session.title,
				startsAt: session.startsAt,
				notice: RECORDING_NOTICE,
			};
		}

		if (guest.status === LiveGuestStatus.ADMITTED) {
			const admitted = await this.admittedShape(guest, session, ticket);
			return {
				status: "admitted",
				sessionId: admitted.sessionId,
				title: admitted.title,
				startsAt: admitted.startsAt,
				notice: admitted.notice,
				token: admitted.token,
				url: admitted.url,
				expiresIn: admitted.expiresIn,
			};
		}

		return {
			status: "waiting",
			sessionId: session.id,
			title: session.title,
			startsAt: session.startsAt,
			notice: RECORDING_NOTICE,
		};
	};

	/* ── Host side ───────────────────────────────────────────────────── */

	lobby = async (sessionId: number) => {
		const db = getDb();
		const fresh = new Date(Date.now() - LOBBY_FRESH_SECONDS * 1000);
		const waiting = await db
			.select({
				id: liveSessionGuests.id,
				displayName: liveSessionGuests.displayName,
				createdAt: liveSessionGuests.createdAt,
			})
			.from(liveSessionGuests)
			.where(
				and(
					eq(liveSessionGuests.sessionId, sessionId),
					eq(liveSessionGuests.status, LiveGuestStatus.WAITING),
					gt(liveSessionGuests.lastSeenAt, fresh),
				),
			)
			.orderBy(asc(liveSessionGuests.createdAt));
		return { waiting };
	};

	/** @info - One decision, one row, one moderator. The guest must belong to this
	 *  session or the update matches nothing and answers 404. */
	private decide = async (
		sessionId: number,
		guestId: number,
		status: LiveGuestStatus,
		moderatorId: number,
	) => {
		const db = getDb();
		const [updated] = await db
			.update(liveSessionGuests)
			.set({
				status,
				decidedAt: new Date(),
				decidedBy: moderatorId,
			})
			.where(
				and(
					eq(liveSessionGuests.id, guestId),
					eq(liveSessionGuests.sessionId, sessionId),
					eq(liveSessionGuests.status, LiveGuestStatus.WAITING),
				),
			)
			.returning();
		if (!updated) return throwNotFoundError("That guest is no longer waiting.");
		return { id: updated.id, status: updated.status };
	};

	admit = async (sessionId: number, guestId: number, moderatorId: number) =>
		this.decide(sessionId, guestId, LiveGuestStatus.ADMITTED, moderatorId);

	deny = async (sessionId: number, guestId: number, moderatorId: number) => {
		const result = await this.decide(
			sessionId,
			guestId,
			LiveGuestStatus.DENIED,
			moderatorId,
		);
		await this.banGuestDevice(sessionId, guestId);
		return result;
	};
}
