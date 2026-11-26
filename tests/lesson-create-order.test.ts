import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - Where a newly created lesson lands.
 *
 * Route-level, like `course-reorder-api.test.ts`: the contract is the whole chain
 * (guards, schema, service), and the position a create gets is what the manage
 * page's list renders. Before the fix every new lesson carried the column
 * default `sort_order = 0`, tied with the first lesson, and rendered second.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const OWNER_AUTH = "auth:lesson-order-owner";
const STRANGER_AUTH = "auth:lesson-order-stranger";
const STUDENT_AUTH = "auth:lesson-order-student";

const OWNER_EMAIL = "lesson.order.owner@hive.test";
const STRANGER_EMAIL = "lesson.order.stranger@hive.test";
const STUDENT_EMAIL = "lesson.order.student@hive.test";

const SLUG = "lesson-order-test-course";
const COMMUNITY_SLUG = "lesson-order-test-community";

const ROLE_REFUSED =
	"Instructor access required. Please select the instructor role first.";
const OWNERSHIP_REFUSED = "You don't have permission to modify this course.";

let db: ReturnType<typeof getDb>;
let app: Hono;
let ownerToken: string;
let strangerToken: string;
let studentToken: string;

let fullModuleId: number;
let emptyModuleId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

/** Children before parents: `courses.instructor_id` is ON DELETE RESTRICT. */
const cleanup = async () => {
	const allCourses = `(SELECT id FROM courses WHERE slug = '${SLUG}')`;
	const allModules = `(SELECT id FROM modules WHERE course_id IN ${allCourses})`;

	await sql(`DELETE FROM lessons WHERE module_id IN ${allModules}`);
	await sql(`DELETE FROM modules WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM courses WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM communities WHERE slug = '${COMMUNITY_SLUG}'`);
	await sql(
		`DELETE FROM users WHERE lower(email) IN ('${OWNER_EMAIL}', '${STRANGER_EMAIL}', '${STUDENT_EMAIL}')`,
	);
};

const post = async (path: string, token: string | null, body: unknown) => {
	const res = await app.request(`/api/v1${path}`, {
		method: "POST",
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as any };
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	return { status: res.status, body: (await res.json()) as any };
};

const rowsOf = (res: { body: any }): any[] =>
	(res.body?.data?.data ?? []) as any[];

/** Ids of a module's lessons, in the order the API returns them. */
const storedLessonIds = async (moduleId: number) =>
	rowsOf(await get(`/modules/${moduleId}/lessons`, ownerToken)).map(
		(l: any) => l.id as number,
	);

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();

	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	ownerToken = jwt.generateToken(OWNER_AUTH);
	strangerToken = jwt.generateToken(STRANGER_AUTH);
	studentToken = jwt.generateToken(STUDENT_AUTH);

	const mkUser = async (first: string, email: string) =>
		(
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${first}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;

	const ownerId = await mkUser("Own", OWNER_EMAIL);
	const strangerId = await mkUser("Stran", STRANGER_EMAIL);
	const studentId = await mkUser("Stud", STUDENT_EMAIL);

	for (const [userId, role] of [
		[ownerId, "instructor"],
		[strangerId, "instructor"],
		[studentId, "student"],
	] as const) {
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${userId}, '${role}')`,
		);
	}

	const existingCommunity = await one(
		`SELECT id FROM communities ORDER BY id LIMIT 1`,
	);
	const communityId =
		existingCommunity?.id ??
		(
			await one(
				`INSERT INTO communities (name, slug, owner_id) VALUES ('Lesson Order Community', '${COMMUNITY_SLUG}', ${ownerId}) RETURNING id`,
			)
		).id;

	const courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ownerId}, ${communityId}, 'Lesson Order Test', '${SLUG}', 'published') RETURNING id`,
		)
	).id as number;

	const mkModule = async (title: string, sortOrder: number) =>
		(
			await one(
				`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, '${title}', ${sortOrder}) RETURNING id`,
			)
		).id as number;

	fullModuleId = await mkModule("Full module", 0);
	emptyModuleId = await mkModule("Empty module", 1);

	/* @info - Deliberately gapped: 0, 4, 9. A fixture of 0, 1, 2 would let an
	 * implementation that returns the row count pass as max + 1. */
	const gaps = [0, 4, 9];
	for (const [index, title] of [
		"Lesson 1",
		"Lesson 2",
		"Lesson 3",
	].entries()) {
		await sql(
			`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${fullModuleId}, '${title}', 'text', 'published', ${gaps[index]})`,
		);
	}

	const cache = CacheService.getInstance();
	const sessions: [string, number, string, string[]][] = [
		[OWNER_AUTH, ownerId, OWNER_EMAIL, ["instructor"]],
		[STRANGER_AUTH, strangerId, STRANGER_EMAIL, ["instructor"]],
		[STUDENT_AUTH, studentId, STUDENT_EMAIL, ["student"]],
	];
	for (const [key, id, email, roles] of sessions) {
		await cache.set(key, {
			id,
			email,
			firstName: "Tester",
			roles,
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	const cache = CacheService.getInstance();
	for (const key of [OWNER_AUTH, STRANGER_AUTH, STUDENT_AUTH]) {
		await cache.delete(key);
	}
	await cleanup();
});

describe("POST /modules/:moduleId/lessons, position", () => {
	it("puts a lesson with no sortOrder last, storing max + 1", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, ownerToken, {
			title: "Appended",
			type: "text",
		});

		expect(res.status).toBe(201);
		expect(res.body.data.data.sortOrder).toBe(10);
		expect(await storedLessonIds(fullModuleId)).toEqual([
			expect.any(Number),
			expect.any(Number),
			expect.any(Number),
			res.body.data.data.id,
		]);
	});

	it("stores 0 for the first lesson of an empty module", async () => {
		const res = await post(`/modules/${emptyModuleId}/lessons`, ownerToken, {
			title: "First",
			type: "text",
		});

		expect(res.status).toBe(201);
		expect(res.body.data.data.sortOrder).toBe(0);
	});

	it("honours an explicit sortOrder, which the AI draft builder sends", async () => {
		const res = await post(`/modules/${emptyModuleId}/lessons`, ownerToken, {
			title: "Pinned",
			type: "text",
			sortOrder: 7,
		});

		expect(res.status).toBe(201);
		expect(res.body.data.data.sortOrder).toBe(7);
	});

	it("refuses a sortOrder that is not an integer", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, ownerToken, {
			title: "Bad",
			type: "text",
			sortOrder: "3",
		});

		expect(res.status).toBe(400);
		expect(res.body.success).toBe(false);
		expect(res.body.error.sortOrder).toBeTruthy();
	});

	it("refuses a sortOrder that is a number but not an integer", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, ownerToken, {
			title: "Bad",
			type: "text",
			sortOrder: 1.5,
		});

		expect(res.status).toBe(400);
		expect(res.body.error.sortOrder).toBeTruthy();
	});
});

describe("POST /modules/:moduleId/lessons, guards", () => {
	it("answers 401 without a token", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, null, {
			title: "Nope",
			type: "text",
		});

		expect(res.status).toBe(401);
	});

	it("answers 403 for a student", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, studentToken, {
			title: "Nope",
			type: "text",
		});

		expect(res.status).toBe(403);
		expect(res.body.error.message).toBe(ROLE_REFUSED);
	});

	it("answers 403 for another instructor", async () => {
		const res = await post(`/modules/${fullModuleId}/lessons`, strangerToken, {
			title: "Nope",
			type: "text",
		});

		expect(res.status).toBe(403);
		expect(res.body.error.message).toBe(OWNERSHIP_REFUSED);
	});

	it("answers 404 for an unknown module", async () => {
		const res = await post("/modules/99999999/lessons", ownerToken, {
			title: "Nope",
			type: "text",
		});

		expect(res.status).toBe(404);
		expect(res.body.error.message).toBe("Module not found");
	});
});
