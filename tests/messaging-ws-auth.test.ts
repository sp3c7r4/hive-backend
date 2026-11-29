import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { messagingWsHandler } from "@/modules/messaging/messaging.ws";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - The WebSocket handshake, over a real socket (a Hono `request()` cannot upgrade).
 *
 * Contract: the FIRST message is `{ type: "auth", token }`; a token in the URL is refused on
 * sight (4401) and never read; anything else before auth, or silence for 5 seconds, closes
 * with 4401. The token must not be accepted from the query string, because that is what put
 * it in logs and console errors.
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
	wss = new WebSocketServer({ noServer: true });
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

	it("refuses a token in the URL on sight, and never reads it", async () => {
		/* @info - A VALID token in the query string, and then silence. Closing within 1.2s is only
		 * possible if the URL is refused on sight: a server that ignored it would wait out the
		 * 5s auth deadline, and one that honoured it would stay open. (An earlier version sent a
		 * ping, which closes 4401 anyway and could not tell these apart.) */
		const res = await run(`/ws?token=${encodeURIComponent(token)}`, () => {});
		expect(res.closeCode).toBe(4401);
		expect(res.types).toEqual([]);
		expect(res.open).toBe(false);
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

	it("closes 4401 when nobody authenticates within the deadline", async () => {
		const res = await run("/ws", () => {}, 6200);
		expect(res.closeCode).toBe(4401);
		expect(res.open).toBe(false);
	}, 15000);
});
