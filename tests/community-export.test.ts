import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - GET /communities/:slug/export, owner only.
 *
 * Two things can go wrong here and both are silent: the guard could let a plain
 * member (or another community's admin) download everyone's email, and the CSV
 * could hand a spreadsheet a formula, or read a stale progress column and lie
 * about completion. Every case below pins one of those.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const OWNER_AUTH = "auth:cex-owner";
const ADMIN_AUTH = "auth:cex-admin";
const MEMBER_AUTH = "auth:cex-member";
const OTHER_ADMIN_AUTH = "auth:cex-other-admin";

const SLUG = "export-test-community";
const OTHER_SLUG = "export-test-other";

let db: ReturnType<typeof getDb>;
let app: Hono;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	await sql(
		`DELETE FROM lesson_progress WHERE enrollment_id IN (SELECT id FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE slug LIKE 'export-test-%'))`,
	);
	await sql(
		`DELETE FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE slug LIKE 'export-test-%')`,
	);
	await sql(
		`DELETE FROM lessons WHERE module_id IN (SELECT id FROM modules WHERE course_id IN (SELECT id FROM courses WHERE slug LIKE 'export-test-%'))`,
	);
	await sql(
		`DELETE FROM modules WHERE course_id IN (SELECT id FROM courses WHERE slug LIKE 'export-test-%')`,
	);
	await sql(`DELETE FROM courses WHERE slug LIKE 'export-test-%'`);
	await sql(
		`DELETE FROM community_members WHERE community_id IN (SELECT id FROM communities WHERE slug LIKE 'export-test-%')`,
	);
	await sql(`DELETE FROM communities WHERE slug LIKE 'export-test-%'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cex.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'cex.%@hive.test'`);
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const text = await res.text();
	return {
		status: res.status,
		text,
		contentType: res.headers.get("content-type") ?? "",
		disposition: res.headers.get("content-disposition") ?? "",
		body: text.startsWith("{") ? JSON.parse(text) : null,
	};
};

const lines = (text: string) => text.trim().split(/\r?\n/);

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	const mkUser = async (first: string, email: string) =>
		(
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${first}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;

	/* A name that a spreadsheet would run as a formula, and one with a comma. */
	ids.owner = await mkUser("Owner", "cex.owner@hive.test");
	ids.admin = await mkUser("=cmd()", "cex.admin@hive.test");
	ids.member = await mkUser("Okoro, Ada", "cex.member@hive.test");
	ids.otherAdmin = await mkUser("Other", "cex.other-admin@hive.test");

	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${ids.owner}, 'instructor')`,
	);

	const communityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, is_paid, price) VALUES ('Export Test', '${SLUG}', ${ids.owner}, false, 0) RETURNING id`,
		)
	).id as number;
	const otherCommunityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, is_paid, price) VALUES ('Export Other', '${OTHER_SLUG}', ${ids.otherAdmin}, false, 0) RETURNING id`,
		)
	).id as number;

	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids.owner}, 'instructor', 'owner', 'active')`,
	);
	for (const [key, memberRole] of [
		["admin", "admin"],
		["member", "member"],
	] as const) {
		await sql(
			`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids[key]}, 'student', '${memberRole}', 'active')`,
		);
	}
	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${otherCommunityId}, ${ids.otherAdmin}, 'instructor', 'owner', 'active')`,
	);

	/* A course with four published lessons, the member enrolled and two lessons
	 * done, and enrollments.progress_percent seeded to a wrong 99 to prove the
	 * export counts lesson_progress instead of reading that column. */
	const courseId = (
		await one(
			`INSERT INTO courses (title, slug, instructor_id, community_id, difficulty, status, visibility, price) VALUES ('Export Course', 'export-test-course', ${ids.owner}, ${communityId}, 'beginner', 'published', 'public', 0) RETURNING id`,
		)
	).id as number;
	const moduleId = (
		await one(
			`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, 'M', 0) RETURNING id`,
		)
	).id as number;
	const lessonIds: number[] = [];
	for (let i = 0; i < 4; i++) {
		lessonIds.push(
			(
				await one(
					`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, 'L${i}', 'text', 'published', ${i}) RETURNING id`,
				)
			).id as number,
		);
	}
	const enrollmentId = (
		await one(
			`INSERT INTO enrollments (user_id, course_id, progress_percent) VALUES (${ids.member}, ${courseId}, 99) RETURNING id`,
		)
	).id as number;
	for (const lessonId of lessonIds.slice(0, 2)) {
		await sql(
			`INSERT INTO lesson_progress (enrollment_id, lesson_id, completed) VALUES (${enrollmentId}, ${lessonId}, true)`,
		);
	}

	const sessions: [string, string, number, string, string[]][] = [
		[
			OWNER_AUTH,
			"owner",
			ids.owner as number,
			"cex.owner@hive.test",
			["instructor"],
		],
		[
			ADMIN_AUTH,
			"admin",
			ids.admin as number,
			"cex.admin@hive.test",
			["student"],
		],
		[
			MEMBER_AUTH,
			"member",
			ids.member as number,
			"cex.member@hive.test",
			["student"],
		],
		[
			OTHER_ADMIN_AUTH,
			"other-admin",
			ids.otherAdmin as number,
			"cex.other-admin@hive.test",
			["instructor"],
		],
	];
	for (const [authKey, short, id, email, roles] of sessions) {
		tokens[short] = jwt.generateToken(authKey);
		await cache.set(authKey, {
			id,
			email,
			firstName: "Tester",
			roles,
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	await cleanup();
});

describe("GET /communities/:slug/export", () => {
	it("answers a members CSV with one row per member", async () => {
		const res = await get(
			`/communities/${SLUG}/export?type=members`,
			tokens.owner ?? "",
		);

		expect(res.status).toBe(200);
		expect(res.contentType).toContain("text/csv");
		expect(res.disposition).toContain(
			`attachment; filename="${SLUG}-members.csv"`,
		);

		const rows = lines(res.text);
		expect(rows[0]).toBe("name,email,role,status,joined_at");
		expect(rows.length).toBe(4);
	});

	it("refuses a plain member and another community's admin", async () => {
		const member = await get(
			`/communities/${SLUG}/export?type=members`,
			tokens.member ?? "",
		);
		const stranger = await get(
			`/communities/${SLUG}/export?type=members`,
			tokens["other-admin"] ?? "",
		);

		expect(member.status).toBe(403);
		expect(stranger.status).toBe(403);
		expect(member.text).not.toContain("name,email");
	});

	it("refuses an unknown type and names the two that work", async () => {
		const res = await get(
			`/communities/${SLUG}/export?type=pdf`,
			tokens.owner ?? "",
		);

		expect(res.status).toBe(400);
		expect(res.body.error.message).toContain("members");
		expect(res.body.error.message).toContain("completion");
	});

	it("neutralises a formula and keeps a comma inside its cell", async () => {
		const res = await get(
			`/communities/${SLUG}/export?type=members`,
			tokens.owner ?? "",
		);

		expect(res.text).toContain("'=cmd()");
		/* Quoted, and still followed by the next column: the comma inside the name
		 * did not start a new cell. */
		expect(res.text).toContain(
			'"Okoro, Ada Tester",cex.member@hive.test,member,active,',
		);
	});

	it("counts completion from lesson_progress, not the seeded column", async () => {
		const res = await get(
			`/communities/${SLUG}/export?type=completion`,
			tokens.owner ?? "",
		);
		expect(res.status).toBe(200);

		const rows = lines(res.text);
		expect(rows[0]).toBe(
			"name,email,courses_enrolled,lessons_completed,completion_percent",
		);
		const memberRow = rows.find((row) => row.includes("cex.member@hive.test"));
		expect(memberRow).toBeTruthy();
		/* 2 of 4 published lessons done = 50, whatever enrollments says. */
		expect(memberRow).toContain(",1,2,50");
		expect(memberRow).not.toContain("99");
	});
});
