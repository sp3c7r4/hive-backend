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
 * A token in the URL (`/ws?token=...`, the old handshake) is refused on sight with 4401 and is
 * never read. Refusing it, rather than quietly accepting it, is deliberate: an old client fails
 * loudly instead of continuing to leak tokens into logs. Deploy the frontend that sends the auth
 * message BEFORE this backend.
 *
 * Protocol (JSON strings, same envelope as REST):
 *   client → server: { type: "auth", token } (first message)
 *                    { type: "ping" }
 *                    { type: "read", conversationId: number }
 *   server → client: { timestamp, status, success, data: { type, payload } }
 *                    ─ ping → pong
 *                    ─ message:new, message:read, message:deleted, error
 *
 * Auth at handshake (token can't be a header in browsers). Invalid/missing
 * token closes with 4401 before the socket is registered.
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

	/** @info - Verifies the token against the session cache and registers the socket. */
	const authenticate = async (token: string, ws: any) => {
		if (userId !== null) return; // already authenticated: a second auth is ignored
		try {
			const decoded = JwtService.getInstance().verifyToken<IJwtPayload>(token);
			const data = await CacheService.getInstance().get<IAuthData>(decoded.authId);
			if (!data?.id) throw new Error("Session not found");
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

		WebsocketEngine.getInstance().add(userId!, ws);
		await ChatPubSubService.getInstance().subscribeUser(userId!);
		ws.send(JSON.stringify(out("auth:ok", {})));
	};

	return {
		onOpen: async (_event, ws) => {
			liveWs = ws;
			/* @info - The old handshake put the token in the URL. Never read it: close at once. */
			if (c.req.query("token") !== undefined) {
				ws.close(AUTH_FAIL_CODE, "Send the token in an auth message");
				return;
			}
			/* @info - Nobody gets to sit on an unauthenticated socket. */
			authTimer = setTimeout(() => {
				if (userId === null) ws.close(AUTH_FAIL_CODE, "Unauthorized");
			}, AUTH_DEADLINE_MS);
		},

		onMessage: async (event, ws) => {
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
		},

		onClose: async () => {
			if (authTimer) clearTimeout(authTimer);
			if (userId === null) return;
			WebsocketEngine.getInstance().remove(userId, liveWs);
			await ChatPubSubService.getInstance().unsubscribeUser(userId);
		},

		onError: (err) => {
			if (userId !== null) console.warn(`[ws] error for user ${userId}:`, (err as unknown as Error)?.message);
		},
	};
});
