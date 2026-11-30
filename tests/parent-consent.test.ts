import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";

/**
 * @info - A parent must not be able to attach themselves to a child by typing an email
 * address. The onboarding form used to accept `childEmail` and wrote a link with
 * `status = 'active'` straight away, with no consent from the child, which made any
 * address on Hive claimable by any adult.
 *
 * The field is gone from the schema and the write path is gone from the service. This
 * test drives the real route with the old field, so a silent reintroduction fails here
 * rather than in production.
 *
 * Requires local Postgres + Redis.
 */

const PARENT_AUTH = "auth:parent-consent-parent";
const PARENT_EMAIL = "parent.consent@hive.test";
const CHILD_EMAIL = "parent.consent.child@hive.test";

let db: ReturnType<typeof getDb>;
let app: Hono;
let token: string;
let parentId: number;
let childId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

/* @info - A red run of this suite (against the old code) leaves the very email job it is
 * supposed to catch sitting in Redis. Clear matching jobs first so the assertion is about
 * this request and not about history. */
const clearJobsFor = async (email: string) => {
	const queue = EmailQueueService.getInstance().getQueue();
	const jobs = await queue.getJobs([
		"waiting",
		"delayed",
		"active",
		"completed",
		"failed",
	]);
	for (const job of jobs) {
		if (JSON.stringify(job.data ?? {}).includes(email.toLowerCase())) {
			await job.remove().catch(() => {});
		}
	}
};

const linksFor = async (parent: number) =>
	(
		await one(
			`SELECT count(*)::int AS n FROM parent_child_links WHERE parent_id = ${parent}`,
		)
	)?.n as number;

const cleanup = async () => {
	await sql(
		`DELETE FROM parent_child_links WHERE parent_id IN (SELECT id FROM users WHERE lower(email) IN ('${PARENT_EMAIL}', '${CHILD_EMAIL}'))`,
	);
	await sql(
		`DELETE FROM users WHERE lower(email) IN ('${PARENT_EMAIL}', '${CHILD_EMAIL}')`,
	);
};

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const cache = CacheService.getInstance();

	childId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Consent', 'Child', '${CHILD_EMAIL}', true) RETURNING id`,
		)
	).id as number;

	parentId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded, email_verified) VALUES ('Consent', 'Parent', '${PARENT_EMAIL}', false, true) RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${parentId}, 'parent')`,
	);

	token = JwtService.getInstance().generateToken(PARENT_AUTH);
	await cache.set(PARENT_AUTH, {
		id: parentId,
		email: PARENT_EMAIL,
		firstName: "Consent",
		roles: ["parent"],
		isAuthenticated: true,
		emailVerified: true,
	});
});

afterAll(async () => {
	await CacheService.getInstance().delete(PARENT_AUTH);
	await cleanup();
});

describe("onboarding and the child link", () => {
	it("ignores a childEmail sent by a parent and writes no link", async () => {
		const before = await linksFor(parentId);
		await clearJobsFor(CHILD_EMAIL);

		const form = new FormData();
		form.append("childEmail", CHILD_EMAIL);
		form.append("notifications", JSON.stringify({ email: true }));

		const res = await app.request("/api/v1/user/onboard", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: form,
		});

		/* @info - The route itself still succeeds: onboarding is about the parent's own
		 * profile. What must not happen is a link. */
		expect(res.status).toBe(200);
		expect(await linksFor(parentId)).toBe(before);
	});

	it("leaves no link in any status for that pair", async () => {
		const rows = await sql(
			`SELECT status FROM parent_child_links WHERE parent_id = ${parentId} AND student_id = ${childId}`,
		);
		expect(rows).toEqual([]);
	});

	it("queues no child-linked email", async () => {
		const jobs = await EmailQueueService.getInstance()
			.getQueue()
			.getJobs(["waiting", "delayed", "active", "completed", "failed"]);
		const matching = jobs.filter((job) =>
			JSON.stringify(job.data ?? {}).includes(CHILD_EMAIL.toLowerCase()),
		);
		expect(matching).toHaveLength(0);
	});
});
