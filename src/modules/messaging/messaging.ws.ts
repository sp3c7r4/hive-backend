import { upgradeWebSocket } from "@hono/node-server";
import { JwtService } from "@/services/jwt.service";
import type { IJwtPayload, IAuthData } from "@/interfaces/auth/auth.interface";
import { CacheService } from "@/services/cache.service";
import { WebsocketEngine } from "@/services/engine/websocket.engine";
import { ChatPubSubService } from "@/services/engine/chat-pubsub.service";
import { MessagingService } from "./messaging.service";
import { MessagingRepository } from "./messaging.repository";
import type { Context } from "hono";

/**
 * @info - WebSocket endpoint: `GET /ws`.
 *
 * Auth: the FIRST message is `{ type: "auth", token: "<accessToken>" }`, sent within
 * AUTH_DEADLINE_MS of the upgrade. The token never appears in a URL, so it cannot land in an
 * access log, a proxy log, a browser history entry or a console error message.
 *
 * DEPRECATED, accepted for one release: a token in the URL (`/ws?token=...`, the old handshake).
 * The two apps deploy separately and the backend goes first, so refusing it here would cut off
 * every already-open frontend until it is redeployed. It is handled exactly like an auth frame
 * (same verification, same registration) and logged as deprecated without the token. Remove it
 * once the frontend that sends the auth message is live everywhere.
 *
 * Protocol (JSON strings, same envelope as REST):
 *   client → server: { type: "auth", token } (first message)
 *                    { type: "ping" }
 *                    { type: "read", conversationId: number }
 *   server → client: { timestamp, status, success, data: { type, payload } }
 *                    ─ auth:ok, ping → pong
 *                    ─ message:new, message:read, message:deleted, error
 *
 * Frames are handled strictly one at a time per socket (see `chain`), so a frame sent right
 * after `auth` waits for it. The socket is not registered with the engine or pub/sub until the
 * token checks out, and is unregistered if it closes while that is still in progress.
 *
 * ⚠️ Registered BEFORE the CORS/RequestLogger middlewares in server.ts —
 * header-modifying middleware breaks the WebSocket upgrade (Hono docs).
 */

const AUTH_FAIL_CODE = 4401;
/** @info - How long a socket may stay open without authenticating. */
const AUTH_DEADLINE_MS = 5000;

const out = (type: string, payload: unknown) => ({
	timestamp: new Date().toISOString(),
	status: 200,
	success: true,
	data: { type, payload },
});

const outErr = (message: string, code = "BAD_EVENT") => ({
	timestamp: new Date().toISOString(),
	status: 400,
	success: false,
	error: { code, message },
});

export const messagingWsHandler = upgradeWebSocket((c: Context) => {
	let userId: number | null = null;
	let userName: string | null = null;
	let liveWs: any = null;
	let authTimer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	let subscribed = false;
	/* @info - One frame at a time: two auth frames cannot both register, and a frame sent
	 * right after `auth` waits for it instead of being rejected as "not authenticated". */
	let chain: Promise<void> = Promise.resolve();

	/** @info - Verifies the token against the session cache and registers the socket. */
	const authenticate = async (token: string, ws: any) => {
		if (userId !== null) return; // already authenticated: a second auth is ignored
		try {
			const decoded = JwtService.getInstance().verifyToken<IJwtPayload>(token);
			const data = await CacheService.getInstance().get<IAuthData>(decoded.authId);
			if (!data?.id) throw new Error("Session not found");
			if (closed) return; // the socket went away while we checked: register nothing
			userId = data.id;
			userName =
				[data.firstName, data.lastName].filter(Boolean).join(" ") ||
				data.email ||
				"User";
		} catch {
			ws.close(AUTH_FAIL_CODE, "Unauthorized");
			return;
		}
		if (authTimer) clearTimeout(authTimer);

		const id = userId as number;
		const engine = WebsocketEngine.getInstance();
		const pubsub = ChatPubSubService.getInstance();
		engine.add(id, ws);
		try {
			await pubsub.subscribeUser(id);
			subscribed = true;
		} catch {
			engine.remove(id, ws);
			userId = null;
			ws.close(AUTH_FAIL_CODE, "Unauthorized");
			return;
		}
		if (closed) {
			/* @info - Closed while subscribing: onClose saw no subscription, so undo it here. */
			engine.remove(id, ws);
			subscribed = false;
			await pubsub.unsubscribeUser(id);
			return;
		}
		ws.send(JSON.stringify(out("auth:ok", {})));
	};

	const handle = async (event: { data: unknown }, ws: any) => {
		let parsed: any;
		try {
			parsed = JSON.parse(String(event.data));
		} catch {
			if (userId === null) {
				ws.close(AUTH_FAIL_CODE, "Unauthorized");
				return;
			}
			ws.send(JSON.stringify(outErr("Invalid JSON", "INVALID_JSON")));
			return;
		}

		if (userId === null) {
			if (parsed?.type === "auth" && typeof parsed.token === "string") {
				await authenticate(parsed.token, ws);
				return;
			}
			ws.close(AUTH_FAIL_CODE, "Unauthorized");
			return;
		}

		if (parsed?.type === "auth") return; // second auth: ignored, no error

		if (parsed?.type === "ping") {
			ws.send(JSON.stringify(out("pong", {})));
			return;
		}

		if (parsed?.type === "read" && parsed.conversationId) {
			try {
				await MessagingService.getInstance().markRead(
					{ id: userId } as any,
					Number(parsed.conversationId),
				);
			} catch (err: any) {
				ws.send(JSON.stringify(outErr(err?.message ?? "Failed to mark read", "MARK_READ_FAILED")));
			}
			return;
		}

		/* Typing broadcast to the other participants (ephemeral, no persistence) */
		if (parsed?.type === "typing" && parsed.conversationId) {
			try {
				const conversationId = Number(parsed.conversationId);
				const repo = MessagingRepository.getInstance();
				const ok = await repo.isParticipant(conversationId, userId);
				if (!ok) return;
				const participants = await repo.getParticipantIds(conversationId);
				const envelope = {
					timestamp: new Date().toISOString(),
					status: 200,
					success: true,
					data: {
						type: "typing",
						payload: {
							conversationId,
							userId,
							name: userName,
							isTyping: parsed.isTyping !== false,
						},
					},
				};
				await Promise.allSettled(
					participants
						.filter((pid) => pid !== userId)
						.map((pid) => ChatPubSubService.getInstance().publishUser(pid, envelope)),
				);
			} catch {
				/* typing is best-effort */
			}
			return;
		}

		ws.send(JSON.stringify(outErr(`Unknown event type: ${parsed?.type ?? "?"}`, "UNKNOWN_EVENT")));
	};

	return {
		onOpen: (_event, ws) => {
			liveWs = ws;
			/* @info - Nobody gets to sit on an unauthenticated socket. */
			authTimer = setTimeout(() => {
				if (userId === null) ws.close(AUTH_FAIL_CODE, "Unauthorized");
			}, AUTH_DEADLINE_MS);
			/* @info - Deprecated URL token (see the header). Runs through the same chain as a frame. */
			const legacy = c.req.query("token");
			if (legacy !== undefined) {
				console.warn("[ws] deprecated: token sent in the URL, send an auth message instead");
				chain = chain.then(() => authenticate(legacy, ws)).catch(() => {});
			}
		},

		onMessage: (event, ws) => {
			/* @info - A closing socket still delivers frames until the peer answers the close. */
			if (closed) return;
			chain = chain.then(() => handle(event, ws)).catch(() => {});
			return chain;
		},

		onClose: async () => {
			closed = true;
			if (authTimer) clearTimeout(authTimer);
			if (userId === null) return;
			WebsocketEngine.getInstance().remove(userId, liveWs);
			if (subscribed) await ChatPubSubService.getInstance().unsubscribeUser(userId);
		},

		onError: (err) => {
			if (userId !== null) console.warn(`[ws] error for user ${userId}:`, (err as unknown as Error)?.message);
		},
	};
});
