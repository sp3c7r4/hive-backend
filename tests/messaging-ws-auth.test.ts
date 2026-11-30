import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { messagingWsHandler } from "@/modules/messaging/messaging.ws";
import { WebsocketEngine } from "@/services/engine/websocket.engine";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - The WebSocket handshake, over a real socket (a Hono `request()` cannot upgrade).
 *
 * Contract: the FIRST message is `{ type: "auth", token }`; anything else before auth, or
 * silence for 5 seconds, closes with 4401. A token in the URL is the deprecated handshake, still
 * accepted for one release so the backend can deploy before the frontend.
 *
 * Needs local Redis (the session cache) like every other DB or cache backed suite here.
 */

const AUTH_ID = "auth:ws-handshake-test";
const USER_ID = 991001;
let server: ReturnType<typeof serve>;
let wss: WebSocketServer;
let port: number;
let token: string;

beforeAll(async () => {
	const app = new Hono();
	app.get("/ws", messagingWsHandler);
	wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
	port = await new Promise<number>((resolve) => {
		server = serve(
			{
				fetch: app.fetch,
				hostname: "127.0.0.1",
				port: 0,
				websocket: { server: wss },
			},
			(info) => resolve(info.port),
		);
	});
	token = JwtService.getInstance().generateToken(AUTH_ID);
	await CacheService.getInstance().set(AUTH_ID, {
		id: USER_ID,
		email: "ws.handshake@hive.test",
		firstName: "Ws",
		lastName: "Test",
		roles: ["student"],
		isAuthenticated: true,
	});
});

afterAll(async () => {
	await CacheService.getInstance().delete(AUTH_ID);
	wss.close();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Outcome {
	closeCode: number | null;
	types: string[];
	open: boolean;
}

/** Opens a socket, runs `script` once it is open, waits `ms`, and reports what happened. */
const run = (
	path: string,
	script: (ws: WebSocket) => void,
	ms = 1200,
): Promise<Outcome> =>
	new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
		const outcome: Outcome = { closeCode: null, types: [], open: false };
		ws.on("open", () => script(ws));
		ws.on("message", (raw) => {
			try {
				const body = JSON.parse(String(raw));
				outcome.types.push(body.data?.type ?? body.error?.code);
			} catch {
				outcome.types.push("raw");
			}
		});
		ws.on("close", (code) => {
			outcome.closeCode = code;
		});
		setTimeout(() => {
			outcome.open = ws.readyState === WebSocket.OPEN;
			ws.terminate();
			resolve(outcome);
		}, ms);
	});

const send = (ws: WebSocket, body: unknown) => ws.send(JSON.stringify(body));

describe("WebSocket handshake: first-message auth", () => {
	it("accepts a valid auth message, answers auth:ok, then serves a ping", async () => {
		const res = await run("/ws", (ws) => {
			send(ws, { type: "auth", token });
			setTimeout(() => send(ws, { type: "ping" }), 400);
		});
		expect(res.types).toEqual(["auth:ok", "pong"]);
		expect(res.open).toBe(true);
		expect(res.closeCode).toBeNull();
	});

	it("still accepts a token in the URL for this release (deprecated)", async () => {
		const res = await run(`/ws?token=${encodeURIComponent(token)}`, (ws) => {
			setTimeout(() => send(ws, { type: "ping" }), 300);
		});
		expect(res.types).toEqual(["auth:ok", "pong"]);
		expect(res.open).toBe(true);
	});

	it("closes 4401 on a bad token in the URL", async () => {
		const res = await run("/ws?token=not-a-token", () => {});
		expect(res.closeCode).toBe(4401);
		expect(res.types).toEqual([]);
	});

	it("closes 4401 on a bad token in the auth message", async () => {
		const res = await run("/ws", (ws) =>
			send(ws, { type: "auth", token: "not-a-token" }),
		);
		expect(res.closeCode).toBe(4401);
		expect(res.types).toEqual([]);
	});

	it("closes 4401 when anything but auth comes first", async () => {
		const ping = await run("/ws", (ws) => send(ws, { type: "ping" }));
		expect(ping.closeCode).toBe(4401);
		expect(ping.types).toEqual([]);

		const garbage = await run("/ws", (ws) => ws.send("not json"));
		expect(garbage.closeCode).toBe(4401);
	});

	it("ignores a second auth message instead of re-registering the socket", async () => {
		const res = await run("/ws", (ws) => {
			send(ws, { type: "auth", token });
			setTimeout(() => {
				send(ws, { type: "auth", token });
				send(ws, { type: "ping" });
			}, 400);
		});
		expect(res.types.filter((t) => t === "auth:ok")).toHaveLength(1);
		expect(res.types).toContain("pong");
		expect(res.open).toBe(true);
	});

	it("serves a frame sent in the same tick as auth instead of closing", async () => {
		const res = await run("/ws", (ws) => {
			send(ws, { type: "auth", token });
			send(ws, { type: "ping" });
		});
		expect(res.types).toEqual(["auth:ok", "pong"]);
		expect(res.open).toBe(true);
	});

	it("answers auth:ok once for two auth frames sent in the same tick", async () => {
		const res = await run("/ws", (ws) => {
			send(ws, { type: "auth", token });
			send(ws, { type: "auth", token });
		});
		expect(res.types.filter((t) => t === "auth:ok")).toHaveLength(1);
		expect(res.types).not.toContain("UNKNOWN_EVENT");
	});

	it("leaves nothing registered when the socket closes right after auth", async () => {
		for (let i = 0; i < 20; i++) {
			await run("/ws", (ws) => {
				send(ws, { type: "auth", token });
				ws.terminate();
			}, 50);
		}
		await new Promise((r) => setTimeout(r, 500));
		expect(WebsocketEngine.getInstance().onlineCount(USER_ID)).toBe(0);
	});

	it("closes 4401 for a valid JWT whose session is gone", async () => {
		const ghost = JwtService.getInstance().generateToken("auth:ws-no-such-session");
		const res = await run("/ws", (ws) => send(ws, { type: "auth", token: ghost }));
		expect(res.closeCode).toBe(4401);
		expect(res.types).toEqual([]);
	});

	it("closes 1009 on an oversized frame instead of buffering it", async () => {
		const res = await run("/ws", (ws) => ws.send("x".repeat(70 * 1024)));
		expect(res.closeCode).toBe(1009);
	});

	it("closes 4401 when nobody authenticates within the deadline", async () => {
		const res = await run("/ws", () => {}, 6200);
		expect(res.closeCode).toBe(4401);
		expect(res.open).toBe(false);
	}, 15000);
});
