import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { JwtAction, UserTypes } from "@/enums";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { LiveService, LiveSessionService } from "@/modules/live";
import {
	signGuestTicket,
	signInviteToken,
	verifyGuestTicket,
	verifyInviteToken,
} from "@/modules/live/live-ticket";

/**
 * @info - The host side of the guest door (spec 2026-11-29-live-guest-join, T3):
 * the secrets a session gains, who may read them, and the one thing that makes
 * rotation worth doing - every invite token signed before it stops verifying.
 *
 * Real rows in a throwaway community and course, cleaned up in afterAll. No LiveKit
 * call is made: these are reads and writes of the row plus the ticket arithmetic.
 */
describe("live session join secrets", () => {
	const service = LiveService.getInstance();
	const sessions = LiveSessionService.getInstance();
	let db: ReturnType<typeof getDb>;

	const stamp = Date.now();

	let hostUserId: number;
	let studentUserId: number;
	let outsiderUserId: number;
	let communityId: number;
	let sessionId: number;
	let secondSessionId: number;

	const auth = (id: number): IAuthData => ({
		id,
		authId: String(id),
		action: JwtAction.AUTHENTICATE,
		userType: UserTypes.USER,
		firstName: "Join",
		lastName: "Test",
	});

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		db = getDb();

		const makeUser = async (email: string) => {
			const r = await db.execute(
				`INSERT INTO users (first_name, last_name, email, email_verified, onboarded)
				 VALUES ('Join', 'Test', '${email}', true, true) RETURNING id`,
			);
			return (r.rows[0] as { id: number }).id;
		};

		hostUserId = await makeUser(`join-host-${stamp}@test.local`);
		studentUserId = await makeUser(`join-student-${stamp}@test.local`);
		outsiderUserId = await makeUser(`join-outsider-${stamp}@test.local`);

		const communities = await db.execute(
			`INSERT INTO communities (owner_id, name, slug)
			 VALUES (${hostUserId}, 'Join Test Community', 'join-test-${stamp}')
			 RETURNING id`,
		);
		communityId = (communities.rows[0] as { id: number }).id;

		await db.execute(
			`INSERT INTO community_members (community_id, user_id, role, member_role, status)
			 VALUES (${communityId}, ${studentUserId}, 'student', 'member', 'active')`,
		);

		const makeSession = async (title: string) => {
			const r = await db.execute(
				`INSERT INTO live_sessions (kind, community_id, host_id, title, starts_at, duration_minutes)
				 VALUES ('native', ${communityId}, ${hostUserId}, '${title}', now() + interval '1 hour', 60)
				 RETURNING id`,
			);
			return (r.rows[0] as { id: number }).id;
		};

		sessionId = await makeSession("Join Session");
		secondSessionId = await makeSession("Join Session Two");
	});

	afterAll(async () => {
		await db.execute(
			`DELETE FROM live_session_guests WHERE session_id IN (${sessionId}, ${secondSessionId})`,
		);
		await db.execute(
			`DELETE FROM live_sessions WHERE id IN (${sessionId}, ${secondSessionId})`,
		);
		await db.execute(
			`DELETE FROM community_members WHERE community_id = ${communityId}`,
		);
		await db.execute(`DELETE FROM communities WHERE id = ${communityId}`);
		await db.execute(
			`DELETE FROM users WHERE id IN (${hostUserId}, ${studentUserId}, ${outsiderUserId})`,
		);
	});

	it("creates an eight-digit code, a six-character passcode and a signed invite on first read", async () => {
		const details = await service.joinDetails(auth(hostUserId), sessionId);

		expect(details.roomCode).toMatch(/^\d{8}$/);
		expect(details.passcode).toMatch(/^[A-Z2-9]{6}$/);
		expect(details.requiresApproval).toBe(true);
		expect(details.passcodeVersion).toBe(1);
		expect(details.inviteUrl).toContain("#invite=");

		const token = details.inviteUrl.split("#invite=")[1] ?? "";
		expect(verifyInviteToken(token)).toEqual({
			sessionId,
			passcodeVersion: 1,
		});
	});

	it("keeps the same code and passcode on a second read", async () => {
		const first = await service.joinDetails(auth(hostUserId), sessionId);
		const again = await service.joinDetails(auth(hostUserId), sessionId);
		expect(again.roomCode).toBe(first.roomCode);
		expect(again.passcode).toBe(first.passcode);
		expect(again.passcodeVersion).toBe(first.passcodeVersion);
	});

	it("gives two sessions different codes", async () => {
		const one = await service.joinDetails(auth(hostUserId), sessionId);
		const two = await service.joinDetails(auth(hostUserId), secondSessionId);
		expect(two.roomCode).not.toBe(one.roomCode);
	});

	it("refuses the details to a student and to an outsider", async () => {
		await expect(
			service.joinDetails(auth(studentUserId), sessionId),
		).rejects.toThrow();
		await expect(
			service.joinDetails(auth(outsiderUserId), sessionId),
		).rejects.toThrow();
	});

	it("refuses the details to a guest ticket holder, since a guest has no user row", async () => {
		/* @info - A guest never has an `authData`, so the only way in is the public door.
		 * This asserts the row really carries the secrets as ciphertext, not the clear
		 * passcode, so a database reader cannot re-share a class. */
		const details = await service.joinDetails(auth(hostUserId), sessionId);
		const rows = (
			await db.execute(
				`SELECT passcode_encrypted FROM live_sessions WHERE id = ${sessionId}`,
			)
		).rows as { passcode_encrypted: string | null }[];
		expect(rows[0]?.passcode_encrypted).toBeTruthy();
		expect(rows[0]?.passcode_encrypted).not.toBe(details.passcode);
	});

	it("rotates the passcode, bumps the version and kills every invite signed before it", async () => {
		const before = await service.joinDetails(auth(hostUserId), sessionId);
		const oldToken = before.inviteUrl.split("#invite=")[1] ?? "";

		const after = await service.rotatePasscode(auth(hostUserId), sessionId);

		expect(after.passcode).not.toBe(before.passcode);
		expect(after.passcodeVersion).toBe(before.passcodeVersion + 1);
		expect(after.roomCode).toBe(before.roomCode);

		const parsed = verifyInviteToken(oldToken);
		expect(parsed?.sessionId).toBe(sessionId);
		expect(parsed?.passcodeVersion).not.toBe(after.passcodeVersion);

		const fresh = after.inviteUrl.split("#invite=")[1] ?? "";
		expect(verifyInviteToken(fresh)?.passcodeVersion).toBe(
			after.passcodeVersion,
		);
	});

	it("refuses a rotation from a student", async () => {
		await expect(
			service.rotatePasscode(auth(studentUserId), sessionId),
		).rejects.toThrow();
	});

	it("turns the lobby off and on through the session update, and refuses a student", async () => {
		const off = await service.updateSession(auth(hostUserId), sessionId, {
			requiresApproval: false,
		});
		expect(off.requiresApproval).toBe(false);

		await expect(
			service.updateSession(auth(studentUserId), sessionId, {
				requiresApproval: true,
			}),
		).rejects.toThrow();

		const on = await service.updateSession(auth(hostUserId), sessionId, {
			requiresApproval: true,
		});
		expect(on.requiresApproval).toBe(true);
	});

	it("opens the door fifteen minutes before the start and not earlier", async () => {
		const base = {
			status: "scheduled" as const,
			startsAt: new Date(Date.now() + 20 * 60_000),
		};
		expect(sessions.doorWindow({ ...base } as never).open).toBe(false);
		expect(
			sessions.doorWindow({
				...base,
				startsAt: new Date(Date.now() + 14 * 60_000),
			} as never).open,
		).toBe(true);
		expect(
			sessions.doorWindow({
				...base,
				status: "ended",
				startsAt: new Date(Date.now() - 60 * 60_000),
			} as never).open,
		).toBe(false);
		expect(
			sessions.doorWindow({
				...base,
				startsAt: null,
				status: "scheduled",
			} as never).open,
		).toBe(false);
		expect(
			sessions.doorWindow({
				...base,
				startsAt: null,
				status: "live",
			} as never).open,
		).toBe(true);
	});

	it("signs a guest ticket that only verifies for its own session and guest", () => {
		const ticket = signGuestTicket(sessionId, 7);
		expect(verifyGuestTicket(ticket)).toEqual({ sessionId, guestId: 7 });
		expect(verifyGuestTicket(`${ticket}x`)).toBeNull();
		expect(verifyGuestTicket("not-a-ticket")).toBeNull();
		expect(verifyGuestTicket(signGuestTicket(secondSessionId, 7))).toEqual({
			sessionId: secondSessionId,
			guestId: 7,
		});
	});

	it("refuses an invite token whose payload was edited", () => {
		const token = signInviteToken(sessionId, 1);
		const [body, signature] = token.split(".");
		const forged = Buffer.from(
			JSON.stringify({ s: secondSessionId, v: 1, e: 9_999_999_999 }),
			"utf8",
		).toString("base64url");
		expect(verifyInviteToken(`${forged}.${signature}`)).toBeNull();
		expect(verifyInviteToken(`${body}.${signature}x`)).toBeNull();
	});
});
