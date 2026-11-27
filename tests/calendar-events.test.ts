import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - GET /calendar/events used to be instructor-only, so a student's calendar
 * answered 403 and looked broken. Now the route takes any signed-in caller and the
 * service decides which sessions that caller can reach: their own, their
 * communities', or the courses they are enrolled in. The cases below pin that, and
 * pin that a stranger still gets nothing.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const HOST_AUTH = "auth:cal-host";
const MEMBER_AUTH = "auth:cal-member";
const ENROLLED_AUTH = "auth:cal-enrolled";
const STRANGER_AUTH = "auth:cal-stranger";

const COMMUNITY_SLUG = "cal-test-community";
const OTHER_COMMUNITY_SLUG = "cal-test-other";
const COURSE_SLUG = "cal-test-course";

let db: ReturnType<typeof getDb>;
let app: Hono;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

/** A session in the current month, so the window always covers it. */
const sessionStart = () => {
	const now = new Date();
	return new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15, 10, 0, 0),
	).toISOString();
};
const month = () => new Date().toISOString().slice(0, 7);

const cleanup = async () => {
	await sql(
		`DELETE FROM live_sessions WHERE community_id IN (SELECT id FROM communities WHERE slug LIKE 'cal-test-%')`,
	);
	await sql(
		`DELETE FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE slug = '${COURSE_SLUG}')`,
	);
	await sql(`DELETE FROM courses WHERE slug = '${COURSE_SLUG}'`);
	await sql(
		`DELETE FROM community_members WHERE community_id IN (SELECT id FROM communities WHERE slug LIKE 'cal-test-%')`,
	);
	await sql(`DELETE FROM communities WHERE slug LIKE 'cal-test-%'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cal.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'cal.%@hive.test'`);
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const body = (await res.json().catch(() => null)) as any;
	return { status: res.status, body };
};

const titles = (body: any) =>
	(body?.data?.data ?? body?.data ?? []).map((row: any) => row.title);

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

	ids.host = await mkUser("Host", "cal.host@hive.test");
	ids.member = await mkUser("Member", "cal.member@hive.test");
	ids.enrolled = await mkUser("Enrolled", "cal.enrolled@hive.test");
	ids.stranger = await mkUser("Stranger", "cal.stranger@hive.test");

	for (const key of ["host", "member", "enrolled", "stranger"] as const) {
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${ids[key]}, '${key === "host" ? "instructor" : "student"}')`,
		);
	}

	ids.community = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, is_paid, price) VALUES ('Cal Test', '${COMMUNITY_SLUG}', ${ids.host}, false, 0) RETURNING id`,
		)
	).id as number;
	ids.otherCommunity = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, is_paid, price) VALUES ('Cal Other', '${OTHER_COMMUNITY_SLUG}', ${ids.host}, false, 0) RETURNING id`,
		)
	).id as number;

	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${ids.community}, ${ids.host}, 'instructor', 'owner', 'active')`,
	);
	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${ids.community}, ${ids.member}, 'student', 'member', 'active')`,
	);

	ids.course = (
		await one(
			`INSERT INTO courses (title, slug, instructor_id, community_id, difficulty, status, visibility, price) VALUES ('Cal Course', '${COURSE_SLUG}', ${ids.host}, ${ids.otherCommunity}, 'beginner', 'published', 'public', 0) RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO enrollments (user_id, course_id) VALUES (${ids.enrolled}, ${ids.course})`,
	);

	const startsAt = sessionStart();
	const mkSession = async (
		title: string,
		communityId: number,
		courseId?: number,
	) =>
		(
			await one(
				`INSERT INTO live_sessions (kind, community_id, course_id, host_id, title, starts_at, duration_minutes, status) VALUES ('native', ${communityId}, ${courseId ?? "NULL"}, ${ids.host}, '${title}', '${startsAt}', 60, 'scheduled') RETURNING id`,
			)
		).id as number;

	await mkSession("Hosted community session", ids.community as number);
	await mkSession("Members only session", ids.community as number);
	await mkSession(
		"Course class",
		ids.otherCommunity as number,
		ids.course as number,
	);

	const sessions: [string, string, number, string, string[]][] = [
		[
			HOST_AUTH,
			"host",
			ids.host as number,
			"cal.host@hive.test",
			["instructor"],
		],
		[
			MEMBER_AUTH,
			"member",
			ids.member as number,
			"cal.member@hive.test",
			["student"],
		],
		[
			ENROLLED_AUTH,
			"enrolled",
			ids.enrolled as number,
			"cal.enrolled@hive.test",
			["student"],
		],
		[
			STRANGER_AUTH,
			"stranger",
			ids.stranger as number,
			"cal.stranger@hive.test",
			["student"],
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

describe("GET /calendar/events", () => {
	it("answers a signed-in student instead of 403", async () => {
		const res = await get(
			`/calendar/events?month=${month()}`,
			tokens.member ?? "",
		);

		expect(res.status).toBe(200);
	});

	it("gives a community member their community's sessions only", async () => {
		const res = await get(
			`/calendar/events?month=${month()}`,
			tokens.member ?? "",
		);
		const shown = titles(res.body);

		expect(shown).toContain("Hosted community session");
		expect(shown).toContain("Members only session");
		expect(shown).not.toContain("Course class");
	});

	it("gives an enrolled student their course class even outside the community", async () => {
		const res = await get(
			`/calendar/events?month=${month()}`,
			tokens.enrolled ?? "",
		);

		expect(titles(res.body)).toEqual(["Course class"]);
	});

	it("gives a stranger nothing", async () => {
		const res = await get(
			`/calendar/events?month=${month()}`,
			tokens.stranger ?? "",
		);

		expect(res.status).toBe(200);
		expect(titles(res.body)).toEqual([]);
	});

	it("still refuses a caller with no token", async () => {
		const res = await get(`/calendar/events?month=${month()}`, "");

		expect(res.status).toBe(401);
	});
});
