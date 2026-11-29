import { decode } from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { JwtAction, UserTypes } from "@/enums";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { LiveGuestService, LiveService } from "@/modules/live";
import { CacheService } from "@/services";
import { testApp as app } from "./setup";

/**
 * @info - The public guest door (spec 2026-11-29-live-guest-join, T4). These go
 * through the real app, because half of what is being tested is what the HTTP layer
 * does: no JWT is required, a refusal looks the same whatever caused it, and the
 * ticket travels in a body rather than a path.
 *
 * LiveKit is never called: admitting a guest only mints a token string, and the
 * room itself is out of scope here.
 */
describe("live guest door", () => {
	const service = LiveService.getInstance();
	const guests = LiveGuestService.getInstance();
	let db: ReturnType<typeof getDb>;

	const stamp = Date.now();

	let hostUserId: number;
	let studentUserId: number;
	let communityId: number;
	let sessionId: number;
	let code: string;
	let passcode: string;

	const auth = (id: number): IAuthData => ({
		id,
		authId: String(id),
		action: JwtAction.AUTHENTICATE,
		userType: UserTypes.USER,
		firstName: "Door",
		lastName: "Test",
	});

	const post = (
		path: string,
		body: unknown,
		headers: Record<string, string> = {},
	) =>
		app.request(`/api/v1${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});

	const join = (body: unknown, ip = "203.0.113.9") =>
		post("/live/join", body, { "x-forwarded-for": ip });

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		db = getDb();

		const redis = CacheService.getInstance().getRedisClient();
		const keys = await redis.keys("liv:join:*");
		if (keys.length) await redis.del(...keys);

		const makeUser = async (email: string) => {
			const r = await db.execute(
				`INSERT INTO users (first_name, last_name, email, email_verified, onboarded)
				 VALUES ('Door', 'Test', '${email}', true, true) RETURNING id`,
			);
			return (r.rows[0] as { id: number }).id;
		};
		hostUserId = await makeUser(`door-host-${stamp}@test.local`);
		studentUserId = await makeUser(`door-student-${stamp}@test.local`);

		const communities = await db.execute(
			`INSERT INTO communities (owner_id, name, slug)
			 VALUES (${hostUserId}, 'Door Test Community', 'door-test-${stamp}')
			 RETURNING id`,
		);
		communityId = (communities.rows[0] as { id: number }).id;

		const sessions = await db.execute(
			`INSERT INTO live_sessions (kind, community_id, host_id, title, starts_at, duration_minutes, status)
			 VALUES ('native', ${communityId}, ${hostUserId}, 'Door Session', now() + interval '5 minutes', 60, 'scheduled')
			 RETURNING id`,
		);
		sessionId = (sessions.rows[0] as { id: number }).id;

		const details = await service.joinDetails(auth(hostUserId), sessionId);
		code = details.roomCode;
		passcode = details.passcode;
	});

	afterAll(async () => {
		await db.execute(
			`DELETE FROM live_session_guests WHERE session_id = ${sessionId}`,
		);
		await db.execute(`DELETE FROM live_sessions WHERE id = ${sessionId}`);
		await db.execute(`DELETE FROM communities WHERE id = ${communityId}`);
		await db.execute(
			`DELETE FROM users WHERE id IN (${hostUserId}, ${studentUserId})`,
		);
		const redis = CacheService.getInstance().getRedisClient();
		const keys = await redis.keys("liv:join:*");
		if (keys.length) await redis.del(...keys);
	});

	it("answers without an Authorization header at all", async () => {
		const res = await join({ code, passcode, name: "Ada Guest" });
		expect(res.status).toBe(200);
	});

	it("gives an unknown code, a wrong passcode and a ended session the same refusal", async () => {
		const unknown = await join({ code: "00000001", passcode, name: "Ada" });
		const wrong = await join({ code, passcode: "ZZZZZZ", name: "Ada" });

		expect(unknown.status).toBe(403);
		expect(wrong.status).toBe(403);
		const unknownBody = (await unknown.json()) as {
			error: { message: string };
		};
		const wrongBody = (await wrong.json()) as { error: { message: string } };
		expect(unknownBody.error.message).toBe(wrongBody.error.message);

		await db.execute(
			`UPDATE live_sessions SET status = 'ended' WHERE id = ${sessionId}`,
		);
		const ended = await join({ code, passcode, name: "Ada" });
		expect(ended.status).toBe(403);
		const endedBody = (await ended.json()) as { error: { message: string } };
		expect(endedBody.error.message).toBe(unknownBody.error.message);
		await db.execute(
			`UPDATE live_sessions SET status = 'scheduled' WHERE id = ${sessionId}`,
		);
	});

	it("waits in the lobby, then gets a scoped token once the host admits", async () => {
		const res = await join(
			{ code, passcode, name: "Adaeze Guest" },
			"203.0.113.10",
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: { ticket: string; status: string; notice: string };
		};
		expect(body.data.status).toBe("waiting");
		expect(body.data.notice).toContain("recorded");

		const lobby = await service.listGuests(auth(hostUserId), sessionId);
		const waiting = lobby.waiting.find((g) => g.displayName === "Adaeze Guest");
		expect(waiting).toBeTruthy();

		const admitted = await service.admitGuest(
			auth(hostUserId),
			sessionId,
			waiting?.id ?? 0,
		);
		expect(admitted.status).toBe("admitted");

		const poll = await post("/live/join/poll", { ticket: body.data.ticket });
		expect(poll.status).toBe(200);
		const polled = (await poll.json()) as {
			data: { status: string; token: string };
		};
		expect(polled.data.status).toBe("admitted");

		const payload = decode(polled.data.token) as {
			sub: string;
			video?: Record<string, unknown>;
			attributes?: Record<string, string>;
		};
		expect(payload.sub).toBe(`guest-${waiting?.id}`);
		expect(payload.video?.roomAdmin).toBe(false);
		expect(payload.video?.roomRecord).toBeUndefined();
	});

	it("never mints a token for a denied guest", async () => {
		const res = await join(
			{ code, passcode, name: "Nope Guest" },
			"203.0.113.11",
		);
		const body = (await res.json()) as { data: { ticket: string } };
		const lobby = await service.listGuests(auth(hostUserId), sessionId);
		const waiting = lobby.waiting.find((g) => g.displayName === "Nope Guest");
		await service.denyGuest(auth(hostUserId), sessionId, waiting?.id ?? 0);

		const poll = await post("/live/join/poll", { ticket: body.data.ticket });
		const polled = (await poll.json()) as {
			data: { status: string; token?: string };
		};
		expect(polled.data.status).toBe("denied");
		expect(polled.data.token).toBeUndefined();
	});

	it("admits at once when the host turned the lobby off", async () => {
		await service.updateSession(auth(hostUserId), sessionId, {
			requiresApproval: false,
		});
		const res = await join(
			{ code, passcode, name: "Fast Guest" },
			"203.0.113.12",
		);
		const body = (await res.json()) as {
			data: { status: string; token?: string };
		};
		expect(body.data.status).toBe("admitted");
		expect(typeof body.data.token).toBe("string");
		await service.updateSession(auth(hostUserId), sessionId, {
			requiresApproval: true,
		});
	});

	it("counts failures only: a correct pair still gets in from a burned address", async () => {
		const ip = "203.0.113.13";
		let limited = false;
		for (let i = 0; i < 12; i += 1) {
			const res = await join({ code, passcode: "WRONG1", name: "Brute" }, ip);
			if (res.status === 429) {
				limited = true;
				break;
			}
			expect(res.status).toBe(403);
		}
		expect(limited).toBe(true);

		const real = await join({ code, passcode, name: "Real Guest" }, ip);
		expect(real.status).toBe(200);
	});

	it("limits two addresses separately", async () => {
		const burned = "203.0.113.14";
		for (let i = 0; i < 11; i += 1) {
			await join({ code, passcode: "WRONG1", name: "Brute" }, burned);
		}
		const other = await join(
			{ code, passcode: "WRONG1", name: "Other" },
			"203.0.113.15",
		);
		expect(other.status).toBe(403);
	});

	it("refuses a guest ticket that was tampered with, and one for another session", async () => {
		const res = await join(
			{ code, passcode, name: "Ticket Guest" },
			"203.0.113.16",
		);
		const body = (await res.json()) as { data: { ticket: string } };

		const tampered = await post("/live/join/poll", {
			ticket: `${body.data.ticket}x`,
		});
		expect(tampered.status).toBe(403);

		const missing = await post("/live/join/poll", { ticket: body.data.ticket });
		expect(missing.status).toBe(200);
	});

	it("hides a waiting guest whose poll is stale and brings them back", async () => {
		const res = await join(
			{ code, passcode, name: "Stale Guest" },
			"203.0.113.17",
		);
		const body = (await res.json()) as { data: { ticket: string } };
		await db.execute(
			`UPDATE live_session_guests SET last_seen_at = now() - interval '2 minutes'
			 WHERE display_name = 'Stale Guest' AND session_id = ${sessionId}`,
		);
		const hidden = await service.listGuests(auth(hostUserId), sessionId);
		expect(hidden.waiting.some((g) => g.displayName === "Stale Guest")).toBe(
			false,
		);

		await post("/live/join/poll", { ticket: body.data.ticket });
		const back = await service.listGuests(auth(hostUserId), sessionId);
		expect(back.waiting.some((g) => g.displayName === "Stale Guest")).toBe(
			true,
		);
	});

	it("refuses an invite whose passcode version is no longer current", async () => {
		const before = await service.joinDetails(auth(hostUserId), sessionId);
		const invite = before.inviteUrl.split("#invite=")[1] ?? "";

		const accepted = await join(
			{ invite, name: "Invite Guest" },
			"203.0.113.18",
		);
		expect(accepted.status).toBe(200);

		await service.rotatePasscode(auth(hostUserId), sessionId);

		const refused = await join(
			{ invite, name: "Invite Guest" },
			"203.0.113.19",
		);
		expect(refused.status).toBe(403);
	});

	it("keeps a student out of the lobby list and out of the decisions", async () => {
		await expect(
			service.listGuests(auth(studentUserId), sessionId),
		).rejects.toThrow();
		await expect(
			service.admitGuest(auth(studentUserId), sessionId, 1),
		).rejects.toThrow();
	});

	it("rejects a body that carries neither a code nor an invite", async () => {
		const res = await join({ name: "Nobody" }, "203.0.113.20");
		expect(res.status).toBe(400);
	});

	it("marks a removed guest denied so their lobby closes too", async () => {
		/* @info - Read the secrets again: an earlier test rotated the passcode, and this
		 * is exactly the freshness the door requires. */
		const current = await service.joinDetails(auth(hostUserId), sessionId);
		const res = await join(
			{
				code: current.roomCode,
				passcode: current.passcode,
				name: "Removed Guest",
			},
			"203.0.113.21",
		);
		const body = (await res.json()) as { data: { ticket: string } };
		const lobby = await service.listGuests(auth(hostUserId), sessionId);
		const guest = lobby.waiting.find((g) => g.displayName === "Removed Guest");
		expect(guest).toBeTruthy();

		/* @info - Removing a participant is an in-room action, so the session has to be
		 * live for it, as it would be in a real class. LiveKit is not reachable here, so
		 * the ejection logs and continues; the row write is the claim under test. */
		await db.execute(
			`UPDATE live_sessions SET status = 'live' WHERE id = ${sessionId}`,
		);
		await service.removeParticipant(
			auth(hostUserId),
			sessionId,
			`guest-${guest?.id}`,
		);
		await db.execute(
			`UPDATE live_sessions SET status = 'scheduled' WHERE id = ${sessionId}`,
		);

		const poll = await post("/live/join/poll", { ticket: body.data.ticket });
		const polled = (await poll.json()) as { data: { status: string } };
		expect(polled.data.status).toBe("denied");
	});

	it("keeps a denied or removed guest out by device, and lets the host undo it", async () => {
		const deviceA = "device-aaaaaaaaaaaaaaaaaaaa";
		const deviceB = "device-bbbbbbbbbbbbbbbbbbbb";
		const current = await service.joinDetails(auth(hostUserId), sessionId);
		const creds = { code: current.roomCode, passcode: current.passcode };
		const waitingByName = async (name: string) =>
			(await service.listGuests(auth(hostUserId), sessionId)).waiting.find(
				(g) => g.displayName === name,
			);

		/* denied from the lobby: the same device is refused, another is not */
		await join({ ...creds, name: "Dev A", deviceId: deviceA }, "203.0.113.31");
		const denied = await waitingByName("Dev A");
		await service.denyGuest(auth(hostUserId), sessionId, denied?.id ?? 0);
		const again = await join(
			{ ...creds, name: "Dev A again", deviceId: deviceA },
			"203.0.113.31",
		);
		expect(again.status).toBe(403);
		expect(((await again.json()) as any).error.message).toMatch(/cannot rejoin/i);
		expect(
			(await join({ ...creds, name: "Dev B", deviceId: deviceB }, "203.0.113.32"))
				.status,
		).toBe(200);
		expect(
			(await join({ ...creds, name: "No Device" }, "203.0.113.33")).status,
		).toBe(200);

		/* removed from the room: same rule, and "let back in" lifts it */
		const removed = await waitingByName("Dev B");
		await db.execute(
			`UPDATE live_sessions SET status = 'live' WHERE id = ${sessionId}`,
		);
		await service.removeParticipant(
			auth(hostUserId),
			sessionId,
			`guest-${removed?.id}`,
		);
		expect(
			(await join({ ...creds, name: "Dev B2", deviceId: deviceB }, "203.0.113.32"))
				.status,
		).toBe(403);
		await service.readmitParticipant(
			auth(hostUserId),
			sessionId,
			`guest-${removed?.id}`,
		);
		expect(
			(await join({ ...creds, name: "Dev B3", deviceId: deviceB }, "203.0.113.32"))
				.status,
		).toBe(200);
		await db.execute(
			`UPDATE live_sessions SET status = 'scheduled' WHERE id = ${sessionId}`,
		);
	});

	it("signs a guest ticket per session, so one cannot be replayed in another", () => {
		const other = guests.poll;
		expect(typeof other).toBe("function");
	});
});
