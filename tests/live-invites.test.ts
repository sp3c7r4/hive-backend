import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { JwtAction, UserTypes } from "@/enums";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { LiveSessionService } from "@/modules/live";
import { EmailQueueService } from "@/services/queues/email.queue.service";

/**
 * @info - Invitations (spec 2026-11-29-live-guest-join, T6). What is asserted is what
 * goes into the queue job, not the rendered email: a template edit must not be able to
 * leak a passcode into a Hive user's inbox unnoticed, and the queue payload is the last
 * place that is still ours.
 *
 * The queue is spied, not mocked: `tests/setup.ts` has already loaded the email service,
 * so `vi.mock` would arrive too late.
 */
describe("live session invites", () => {
	const sessions = LiveSessionService.getInstance();
	let db: ReturnType<typeof getDb>;

	const stamp = Date.now();

	let hostUserId: number;
	let studentUserId: number;
	let outsiderUserId: number;
	let communityId: number;
	let sessionId: number;

	const auth = (id: number): IAuthData => ({
		id,
		authId: String(id),
		action: JwtAction.AUTHENTICATE,
		userType: UserTypes.USER,
		firstName: "Invite",
		lastName: "Test",
	});

	type Job = {
		message: {
			to: string;
			subject: string;
			attachments?: { filename?: string; content?: string }[];
		};
		locals: Record<string, unknown>;
	};

	let jobs: Job[] = [];
	/* @info - `add` is an instance field on the queue service, not a prototype method, so
	 * it is replaced on the singleton and put back afterwards. */
	const queue = EmailQueueService.getInstance();
	const originalAdd = queue.add;

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		db = getDb();

		const makeUser = async (email: string) => {
			const r = await db.execute(
				`INSERT INTO users (first_name, last_name, email, email_verified, onboarded)
				 VALUES ('Invite', 'Test', '${email}', true, true) RETURNING id`,
			);
			return (r.rows[0] as { id: number }).id;
		};
		hostUserId = await makeUser(`invite-host-${stamp}@test.local`);
		studentUserId = await makeUser(`invite-student-${stamp}@test.local`);
		outsiderUserId = await makeUser(`invite-outsider-${stamp}@test.local`);

		const communities = await db.execute(
			`INSERT INTO communities (owner_id, name, slug)
			 VALUES (${hostUserId}, 'Invite Community', 'invite-test-${stamp}')
			 RETURNING id`,
		);
		communityId = (communities.rows[0] as { id: number }).id;

		const sessionsRows = await db.execute(
			`INSERT INTO live_sessions (kind, community_id, host_id, title, starts_at, duration_minutes)
			 VALUES ('native', ${communityId}, ${hostUserId}, 'Algebra revision', now() + interval '1 day', 60)
			 RETURNING id`,
		);
		sessionId = (sessionsRows.rows[0] as { id: number }).id;

		queue.add = (async (_name: string, payload: Job) => {
			jobs.push(payload);
			return { id: String(jobs.length) } as never;
		}) as never;
	});

	afterAll(async () => {
		queue.add = originalAdd;
		await db.execute(`DELETE FROM live_sessions WHERE id = ${sessionId}`);
		await db.execute(`DELETE FROM communities WHERE id = ${communityId}`);
		await db.execute(
			`DELETE FROM users WHERE id IN (${hostUserId}, ${studentUserId}, ${outsiderUserId})`,
		);
	});

	it("refuses a student, and queues nothing", async () => {
		jobs = [];
		await expect(
			sessions.sendInvites(auth(studentUserId), sessionId, {
				userIds: [studentUserId],
			}),
		).rejects.toThrow();
		expect(jobs).toHaveLength(0);
	});

	it("gives a Hive user a dashboard link and no passcode", async () => {
		jobs = [];
		const result = await sessions.sendInvites(auth(hostUserId), sessionId, {
			userIds: [studentUserId],
		});
		expect(result.queued).toBe(1);
		expect(jobs).toHaveLength(1);

		const job = jobs[0]!;
		expect(job.message.to).toBe(`invite-student-${stamp}@test.local`);
		expect(job.locals.link).toContain("/dashboard/calendar");
		expect(job.locals).not.toHaveProperty("passcode");
		expect(job.locals).not.toHaveProperty("roomCode");
	});

	it("gives an external address the guest link, the code and the passcode", async () => {
		jobs = [];
		const details = await sessions.joinDetails(auth(hostUserId), sessionId);
		await sessions.sendInvites(auth(hostUserId), sessionId, {
			emails: ["guest@example.com"],
		});

		expect(jobs).toHaveLength(1);
		const job = jobs[0]!;
		expect(job.message.to).toBe("guest@example.com");
		expect(job.locals.roomCode).toBe(details.roomCode);
		expect(job.locals.passcode).toBe(details.passcode);
		expect(String(job.locals.link)).toContain("#invite=");
	});

	it("carries one calendar file per email", async () => {
		jobs = [];
		await sessions.sendInvites(auth(hostUserId), sessionId, {
			userIds: [studentUserId],
			emails: ["second@example.com"],
		});
		expect(jobs).toHaveLength(2);
		for (const job of jobs) {
			expect(job.message.attachments).toHaveLength(1);
			const file = job.message.attachments?.[0];
			expect(file?.filename).toBe(`hive-live-${sessionId}.ics`);
			expect(file?.content).toContain("BEGIN:VCALENDAR");
			expect(file?.content).toContain("SUMMARY:Algebra revision");
			expect(file?.content).toContain("END:VEVENT");
		}
	});

	it("queues nothing for an empty invite list", async () => {
		jobs = [];
		await expect(
			sessions.sendInvites(auth(hostUserId), sessionId, {}),
		).resolves.toEqual({ queued: 0 });
		expect(jobs).toHaveLength(0);
	});
});
