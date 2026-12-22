import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { classify, safeSenderName } from "@/modules/mail/mail.audience";
import { purgeMail } from "@/modules/mail/mail.purge";
import { markMailRecipient } from "@/modules/mail/mail.tracking";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";

/**
 * @info - Hive Mail over HTTP (spec 2026-12-22). The queue is mocked: what matters here is who is
 * chosen, what is written, and what each job carries. Requires local Postgres + Redis.
 */

const P = "mailtest";
const EMAILS = [
	"owner",
	"other",
	"s1",
	"s2",
	"s3",
	"s4",
	"s5",
	"s6",
	"stranger",
	"student",
].map((n) => `${P}.${n}@hive.test`);
const SLUG = `${P}-community`;
const COURSE = `${P}-course`;
const mailOf = (n: string) => `${P}.${n}@hive.test`;

let app: Hono;
let db: ReturnType<typeof getDb>;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};
let courseId: number;
let communityId: number;
const add = vi.fn().mockResolvedValue(undefined);

const sql = async (s: string) => (await db.execute(s)).rows as any[];
const one = async (s: string) => (await sql(s))[0];
const list = EMAILS.map((e) => `'${e}'`).join(", ");

const cleanup = async () => {
	await sql(
		`DELETE FROM mail_messages WHERE owner_id IN (SELECT id FROM users WHERE email IN (${list}))`,
	);
	await sql(
		`DELETE FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE slug = '${COURSE}')`,
	);
	await sql(`DELETE FROM courses WHERE slug = '${COURSE}'`);
	await sql(`DELETE FROM communities WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM users WHERE email IN (${list})`);
};

const call = async (
	method: string,
	path: string,
	who: string | null,
	body?: unknown,
) => {
	const res = await app.request(`/api/v1${path}`, {
		method,
		headers: {
			"Content-Type": "application/json",
			...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: res.status, data: json?.data, json };
};

const fresh = () => crypto.randomUUID();
const comm = { kind: "community", slug: SLUG };
const send = (who: string, audience: unknown, extra: any = {}) =>
	call("POST", "/mail/messages", who, {
		audience,
		subject: "Class update",
		bodyHtml: "<p>Hello class</p>",
		idempotencyKey: fresh(),
		...extra,
	});

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();
	const { testApp } = await import("./setup");
	app = testApp;
	vi.spyOn(EmailQueueService.getInstance(), "add").mockImplementation(
		add as never,
	);

	const mk = async (
		n: string,
		opts: { verified?: boolean; off?: boolean } = {},
	) => {
		const verified = opts.verified === false ? "NULL" : "now()";
		const off = opts.off ? "now()" : "NULL";
		ids[n] = (
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded, email_verified_at, marketing_emails_off_at)
				 VALUES ('${n}', 'Tester', '${mailOf(n)}', true, ${verified}, ${off}) RETURNING id`,
			)
		).id;
	};
	await mk("owner");
	await mk("other");
	await mk("s1");
	await mk("s2", { off: true });
	await mk("s3", { verified: false });
	await mk("s4");
	await mk("s5");
	await mk("s6");
	await mk("stranger");
	await mk("student");
	for (const [n, role] of [
		["owner", "instructor"],
		["other", "instructor"],
		["student", "student"],
	] as const)
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${ids[n]}, '${role}')`,
		);

	communityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id) VALUES ('Mail Test', '${SLUG}', ${ids.owner}) RETURNING id`,
		)
	).id;
	const member = (n: string, status: string, memberRole = "member") =>
		sql(
			`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids[n]}, 'student', '${memberRole}', '${status}')`,
		);
	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids.owner}, 'instructor', 'owner', 'active')`,
	);
	await member("s1", "active");
	await member("s2", "active");
	await member("s3", "active");
	await member("s4", "blocked");
	await member("s5", "pending");
	await member("s6", "active");
	courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ids.owner}, ${communityId}, 'Mail Course', '${COURSE}', 'published') RETURNING id`,
		)
	).id;
	await sql(
		`INSERT INTO enrollments (user_id, course_id) VALUES (${ids.s1}, ${courseId}), (${ids.s2}, ${courseId})`,
	);

	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();
	for (const [n, role] of [
		["owner", "instructor"],
		["other", "instructor"],
		["student", "student"],
	] as const) {
		const authId = `auth:${P}-${n}`;
		tokens[n] = jwt.generateToken(authId);
		await cache.set(authId, {
			id: ids[n],
			email: mailOf(n),
			firstName: n,
			roles: [role],
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	await cleanup();
});

describe("pure rules", () => {
	it("classifies once, in order: inactive, unverified, unsubscribed", () => {
		const base = {
			userId: 1,
			email: "a@example.com",
			firstName: "A",
			inactive: false,
			verified: true,
			unsubscribed: false,
		};
		const { send, skipped } = classify([
			base,
			{ ...base, userId: 2, inactive: true, unsubscribed: true },
			{ ...base, userId: 3, verified: false, unsubscribed: true },
			{ ...base, userId: 4, email: null },
			{ ...base, userId: 5, unsubscribed: true },
		]);
		expect(send.map((c) => c.userId)).toEqual([1]);
		expect(skipped).toEqual({ unsubscribed: 1, inactive: 1, unverified: 2 });
	});

	it("a display name cannot carry a header or angle bracket", () => {
		expect(safeSenderName("Ada\r\nBcc: x@y.z", 'O"<b>')).not.toMatch(
			/[\r\n<>"]/,
		);
		expect(safeSenderName("", "")).toBe("Your instructor");
	});
});

describe("POST /mail/audience", () => {
	it("community: counts who gets it and why others do not (AC1, AC4)", async () => {
		const r = await call("POST", "/mail/audience", "owner", { audience: comm });
		expect(r.status).toBe(200);
		expect(r.data).toMatchObject({
			label: "Mail Test",
			total: 6,
			willSend: 2,
			skipped: { unsubscribed: 1, inactive: 2, unverified: 1 },
		});
	});

	it("course: enrolled students only, owner only (AC2)", async () => {
		const ok = await call("POST", "/mail/audience", "owner", {
			audience: { kind: "course", courseId },
		});
		expect(ok.data).toMatchObject({
			total: 2,
			willSend: 1,
			skipped: { unsubscribed: 1 },
		});
		expect(
			(
				await call("POST", "/mail/audience", "other", {
					audience: { kind: "course", courseId },
				})
			).status,
		).toBe(403);
		expect(
			(
				await call("POST", "/mail/audience", "owner", {
					audience: { kind: "course", courseId: 999999999 },
				})
			).status,
		).toBe(404);
	});

	it("selected: a stranger is counted as inactive, never revealed (AC3)", async () => {
		const r = await call("POST", "/mail/audience", "owner", {
			audience: {
				kind: "selected",
				communitySlug: SLUG,
				userIds: [ids.s1, ids.stranger],
			},
		});
		expect(r.data).toMatchObject({
			total: 2,
			willSend: 1,
			skipped: { inactive: 1 },
		});
	});

	it("selected without a community: members of any owned community, once each", async () => {
		const r = await call("POST", "/mail/audience", "owner", {
			audience: { kind: "selected", userIds: [ids.s1, ids.s2, ids.stranger] },
		});
		expect(r.data).toMatchObject({
			label: "Selected members",
			total: 3,
			willSend: 1,
			skipped: { unsubscribed: 1, inactive: 1 },
		});
		/* another instructor owns none of those communities: everyone is just "inactive" */
		const other = await call("POST", "/mail/audience", "other", {
			audience: { kind: "selected", userIds: [ids.s1] },
		});
		expect(other.data).toMatchObject({ willSend: 0, skipped: { inactive: 1 } });
	});

	it("403 for a non-admin instructor and a student, 404 unknown, 401 no token (AC1)", async () => {
		expect(
			(await call("POST", "/mail/audience", "other", { audience: comm }))
				.status,
		).toBe(403);
		expect(
			(await call("POST", "/mail/audience", "student", { audience: comm }))
				.status,
		).toBe(403);
		expect(
			(
				await call("POST", "/mail/audience", "owner", {
					audience: { kind: "community", slug: "nope-nope" },
				})
			).status,
		).toBe(404);
		expect(
			(await call("POST", "/mail/audience", null, { audience: comm })).status,
		).toBe(401);
	});

	it("400 on a bad body", async () => {
		expect(
			(
				await call("POST", "/mail/audience", "owner", {
					audience: { kind: "selected", communitySlug: SLUG, userIds: [] },
				})
			).status,
		).toBe(400);
	});
});

describe("POST /mail/messages", () => {
	it("202, one sanitized job per eligible person, headers and no reply-to (AC9, AC10)", async () => {
		add.mockClear();
		const r = await send("owner", comm, {
			bodyHtml:
				'<p>Hi</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src=x onerror=alert(1)>',
		});
		expect(r.status).toBe(202);
		expect(r.data).toMatchObject({ status: "queued", willSend: 2 });
		expect(add).toHaveBeenCalledTimes(2);
		const [name, job] = add.mock.calls[0] as [string, any];
		expect(name).toBe("instructor-message");
		expect(job.message.replyTo).toBeUndefined();
		expect(job.message.headers["List-Unsubscribe"]).toContain(
			"/email/unsubscribe/",
		);
		expect(job.message.headers["List-Unsubscribe-Post"]).toBe(
			"List-Unsubscribe=One-Click",
		);
		expect(job.fromName).toBe("owner Tester via Hive");
		expect(job.locals.bodyHtml).not.toMatch(/script|javascript:|onerror|<img/i);
		expect(job.locals.unsubscribeUrl).toContain("/unsubscribe?t=");
		const rows = await sql(
			`SELECT status FROM mail_recipients WHERE message_id = ${r.data.id}`,
		);
		expect(rows).toHaveLength(2);
		const sent = add.mock.calls.map((c) => (c[1] as any).message.to).sort();
		expect(sent).toEqual([mailOf("s1"), mailOf("s6")].sort());
	});

	it("the same idempotencyKey sends once (AC6)", async () => {
		add.mockClear();
		const key = fresh();
		const a = await send("owner", comm, { idempotencyKey: key });
		const b = await send("owner", comm, { idempotencyKey: key });
		expect(a.status).toBe(202);
		expect(b.status).toBe(200);
		expect(b.data.id).toBe(a.data.id);
		expect(add).toHaveBeenCalledTimes(2);
	});

	it("nobody eligible answers 400 and writes nothing (AC5)", async () => {
		const before = await one(
			`SELECT count(*)::int AS n FROM mail_messages WHERE owner_id = ${ids.owner}`,
		);
		const r = await send("owner", {
			kind: "selected",
			communitySlug: SLUG,
			userIds: [ids.s2],
		});
		expect(r.status).toBe(400);
		const after = await one(
			`SELECT count(*)::int AS n FROM mail_messages WHERE owner_id = ${ids.owner}`,
		);
		expect(after.n).toBe(before.n);
	});

	it("subject and body limits (AC7)", async () => {
		expect((await send("owner", comm, { subject: "ab" })).status).toBe(400);
		expect(
			(await send("owner", comm, { subject: "x".repeat(151) })).status,
		).toBe(400);
		expect(
			(await send("owner", comm, { bodyHtml: "x".repeat(20001) })).status,
		).toBe(400);
		expect((await send("owner", comm, { bodyHtml: "<p> </p>" })).status).toBe(
			400,
		);
	});

	it("5 messages in 24 hours, then 429 (AC7)", async () => {
		await sql(`DELETE FROM mail_messages WHERE owner_id = ${ids.owner}`);
		for (let i = 0; i < 5; i++)
			expect((await send("owner", comm)).status).toBe(202);
		const sixth = await send("owner", comm);
		expect(sixth.status).toBe(429);
		expect(JSON.stringify(sixth.json)).toContain("5 messages");
	});

	it("403 for another instructor (AC1)", async () => {
		expect((await send("other", comm)).status).toBe(403);
	});
});

describe("history and tracking", () => {
	it("lists own messages, another sender's id is a 404 (AC8)", async () => {
		const mine = await call("GET", "/mail/messages", "owner");
		expect(mine.status).toBe(200);
		expect(mine.data.items.length).toBeGreaterThan(0);
		const id = mine.data.items[0].id;
		expect(
			(await call("GET", `/mail/messages/${id}`, "owner")).data.bodyHtml,
		).toContain("Hello class");
		expect((await call("GET", `/mail/messages/${id}`, "other")).status).toBe(
			404,
		);
		expect(
			(await call("GET", "/mail/messages", "other")).data.items,
		).toHaveLength(0);
	});

	it("the worker hook flips rows and sets completed_at when none are queued (AC11)", async () => {
		await sql(`DELETE FROM mail_messages WHERE owner_id = ${ids.owner}`);
		const r = await send("owner", comm);
		const rows = await sql(
			`SELECT id FROM mail_recipients WHERE message_id = ${r.data.id} ORDER BY id`,
		);
		await markMailRecipient(rows[0].id, "sent");
		expect(
			(
				await one(
					`SELECT completed_at FROM mail_messages WHERE id = ${r.data.id}`,
				)
			).completed_at,
		).toBeNull();
		await markMailRecipient(rows[1].id, "failed", "Could not be sent");
		expect(
			(
				await one(
					`SELECT completed_at FROM mail_messages WHERE id = ${r.data.id}`,
				)
			).completed_at,
		).not.toBeNull();
		const detail = await call("GET", `/mail/messages/${r.data.id}`, "owner");
		expect(detail.data.counts).toMatchObject({ sent: 1, failed: 1, queued: 0 });
		expect(JSON.stringify(detail.data.failed)).not.toContain("@");
	});

	it("purge removes messages older than 365 days and nothing newer (AC12)", async () => {
		await sql(`DELETE FROM mail_messages WHERE owner_id = ${ids.owner}`);
		const mkRow = (key: string, age: string) =>
			sql(
				`INSERT INTO mail_messages (owner_id, subject, body_html, audience_kind, audience_label, recipients_total, idempotency_key, created_at)
				 VALUES (${ids.owner}, 'Old one', '<p>x</p>', 'community', 'Mail Test', 1, '${key}', now() - interval '${age}')`,
			);
		await mkRow("purge-old-key", "400 days");
		await mkRow("purge-new-key", "364 days");
		await purgeMail();
		const left = await sql(
			`SELECT idempotency_key FROM mail_messages WHERE owner_id = ${ids.owner}`,
		);
		expect(left.map((r) => r.idempotency_key)).toEqual(["purge-new-key"]);
	});
});
