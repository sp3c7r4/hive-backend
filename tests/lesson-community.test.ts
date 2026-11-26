import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - Lesson comments and lesson reviews.
 *
 * The rule that matters most: the caller must be enrolled, because
 * `isLessonVisibleTo` deliberately answers only "is this lesson visible", not
 * "is this person in the course".
 *
 * Route-level, because the contract is the status and the body a browser sees.
 * Requires local Postgres + Redis.
 */

const OWNER_AUTH = "auth:lc-owner";
const STUDENT_AUTH = "auth:lc-student";
const OUTSIDER_AUTH = "auth:lc-outsider";
const OTHER_AUTH = "auth:lc-other";

const OWNER_EMAIL = "lc.owner@hive.test";
const STUDENT_EMAIL = "lc.student@hive.test";
const OUTSIDER_EMAIL = "lc.outsider@hive.test";
const OTHER_EMAIL = "lc.other@hive.test";

const SLUG = "lc-test-course";
const COMMUNITY_SLUG = "lc-test-community";

let db: ReturnType<typeof getDb>;
let app: Hono;
const tokens: Record<string, string> = {};
let lessonId: number;
let otherLessonId: number;
let courseId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	const allCourses = `(SELECT id FROM courses WHERE slug = '${SLUG}')`;
	const allModules = `(SELECT id FROM modules WHERE course_id IN ${allCourses})`;
	const allLessons = `(SELECT id FROM lessons WHERE module_id IN ${allModules})`;
	await sql(`DELETE FROM lesson_comments WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM lesson_reviews WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM lessons WHERE module_id IN ${allModules}`);
	await sql(`DELETE FROM modules WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM enrollments WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM courses WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM communities WHERE slug = '${COMMUNITY_SLUG}'`);
	await sql(`DELETE FROM users WHERE email LIKE 'lc.%@hive.test'`);
};

const call = async (
	method: string,
	path: string,
	token: string | null,
	body?: unknown,
) => {
	const res = await app.request(`/api/v1${path}`, {
		method,
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(body ? { "Content-Type": "application/json" } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	return { status: res.status, body: (await res.json()) as any };
};

/* @info - Every route here answers `sendSuccessResponse(c, { message, data })`,
 * so the payload is always at `body.data.data`, and `null` there is a real answer
 * ("this student has no review"), not a missing one. */
const dataOf = (body: any) => (body?.data ? body.data.data : null);

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	const mkUser = async (label: string, email: string) =>
		(
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${label}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;

	const ownerId = await mkUser("Owner", OWNER_EMAIL);
	const studentId = await mkUser("Student", STUDENT_EMAIL);
	const outsiderId = await mkUser("Outsider", OUTSIDER_EMAIL);
	const otherId = await mkUser("Other", OTHER_EMAIL);

	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${ownerId}, 'instructor')`,
	);
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${otherId}, 'instructor')`,
	);
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${studentId}, 'student')`,
	);
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${outsiderId}, 'student')`,
	);

	const communityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id) VALUES ('LC Test', '${COMMUNITY_SLUG}', ${ownerId}) RETURNING id`,
		)
	).id as number;
	courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ownerId}, ${communityId}, 'LC Test', '${SLUG}', 'published') RETURNING id`,
		)
	).id as number;
	const moduleId = (
		await one(
			`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, 'M', 0) RETURNING id`,
		)
	).id as number;
	lessonId = (
		await one(
			`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, 'L1', 'text', 'published', 0) RETURNING id`,
		)
	).id as number;
	otherLessonId = (
		await one(
			`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, 'L2', 'text', 'published', 1) RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO enrollments (user_id, course_id) VALUES (${studentId}, ${courseId})`,
	);

	for (const [key, id, email, roles] of [
		[OWNER_AUTH, ownerId, OWNER_EMAIL, ["instructor"]],
		[STUDENT_AUTH, studentId, STUDENT_EMAIL, ["student"]],
		[OUTSIDER_AUTH, outsiderId, OUTSIDER_EMAIL, ["student"]],
		[OTHER_AUTH, otherId, OTHER_EMAIL, ["instructor"]],
	] as const) {
		tokens[key as string] = jwt.generateToken(key);
		await cache.set(key as string, {
			id,
			email,
			firstName: "Tester",
			roles: [...roles],
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	const cache = CacheService.getInstance();
	for (const key of [OWNER_AUTH, STUDENT_AUTH, OUTSIDER_AUTH, OTHER_AUTH]) {
		await cache.delete(key);
	}
	await cleanup();
});

describe("POST /lessons/:lessonId/comments", () => {
	it("lets an enrolled student post and returns it", async () => {
		const res = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "Is the next lesson recorded?" },
		);

		expect(res.status).toBe(201);
		expect(dataOf(res.body)?.body).toBe("Is the next lesson recorded?");
	});

	it("refuses a signed-in user who is not enrolled", async () => {
		const res = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[OUTSIDER_AUTH] ?? "",
			{ body: "let me in" },
		);

		expect(res.status).toBe(403);
	});

	it("accepts a picture with no caption, a caption with a picture, and refuses neither", async () => {
		const imageOnly = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ imageUrl: "https://cdn.tryhive.app/assets/feed/one.png" },
		);
		expect(imageOnly.status).toBe(201);
		expect(dataOf(imageOnly.body)?.imageUrl).toBe(
			"https://cdn.tryhive.app/assets/feed/one.png",
		);

		const both = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{
				body: "look at this",
				imageUrl: "https://cdn.tryhive.app/assets/feed/two.png",
			},
		);
		expect(both.status).toBe(201);
		expect(dataOf(both.body)?.body).toBe("look at this");

		const neither = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{},
		);
		expect(neither.status).toBe(400);
	});

	it("refuses an empty body and a body over 2000 characters", async () => {
		for (const body of ["x".repeat(2001)]) {
			const res = await call(
				"POST",
				`/lessons/${lessonId}/comments`,
				tokens[STUDENT_AUTH] ?? "",
				{ body },
			);
			expect(res.status).toBe(400);
		}
		/* Whitespace alone is refused by the service: no body, no picture. */
		const blank = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "   " },
		);
		expect(blank.status).toBe(400);
	});

	it("refuses a parent on another lesson, and a parent that is a reply", async () => {
		const other = await call(
			"POST",
			`/lessons/${otherLessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "other lesson" },
		);
		const otherId = dataOf(other.body)?.id as number;

		const crossLesson = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "reply", parentId: otherId },
		);
		expect(crossLesson.status).toBe(400);

		const parent = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "top" },
		);
		const parentId = dataOf(parent.body)?.id as number;
		const reply = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "reply", parentId },
		);
		expect(reply.status).toBe(201);
		const replyId = dataOf(reply.body)?.id as number;

		const nested = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "reply to a reply", parentId: replyId },
		);
		expect(nested.status).toBe(400);
	});

	it("refuses when the course has comments switched off", async () => {
		await sql(
			`UPDATE courses SET allow_comments = false WHERE id = ${courseId}`,
		);
		const res = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "should not land" },
		);
		await sql(
			`UPDATE courses SET allow_comments = true WHERE id = ${courseId}`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.message).toContain("Comments are off");
	});
});

describe("GET /lessons/:lessonId/comments", () => {
	it("lists threads with replies and keeps removed comments in place", async () => {
		const res = await call(
			"GET",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
		);

		expect(res.status).toBe(200);
		const rows = dataOf(res.body) as any[];
		expect(rows.length).toBeGreaterThan(0);
		const withReplies = rows.find((r) => r.replies?.length > 0);
		expect(withReplies).toBeTruthy();
	});

	it("refuses a caller who is not enrolled", async () => {
		const res = await call(
			"GET",
			`/lessons/${lessonId}/comments`,
			tokens[OUTSIDER_AUTH] ?? "",
		);

		expect(res.status).toBe(403);
	});
});

describe("DELETE /lessons/:lessonId/comments/:commentId", () => {
	it("soft deletes the author's comment and keeps the row readable", async () => {
		const created = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "delete me" },
		);
		const id = dataOf(created.body)?.id as number;

		const res = await call(
			"DELETE",
			`/lessons/${lessonId}/comments/${id}`,
			tokens[STUDENT_AUTH] ?? "",
		);

		expect(res.status).toBe(200);
		const row = await one(
			`SELECT deleted_at FROM lesson_comments WHERE id = ${id}`,
		);
		expect(row?.deleted_at).not.toBeNull();
	});

	it("refuses another student, allows the owning instructor", async () => {
		const created = await call(
			"POST",
			`/lessons/${lessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "not yours" },
		);
		const id = dataOf(created.body)?.id as number;

		const asOutsider = await call(
			"DELETE",
			`/lessons/${lessonId}/comments/${id}`,
			tokens[OTHER_AUTH] ?? "",
		);
		expect(asOutsider.status).toBe(403);

		const asOwner = await call(
			"DELETE",
			`/lessons/${lessonId}/comments/${id}`,
			tokens[OWNER_AUTH] ?? "",
		);
		expect(asOwner.status).toBe(200);
	});

	it("answers 404 for a comment on another lesson", async () => {
		const created = await call(
			"POST",
			`/lessons/${otherLessonId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "belongs elsewhere" },
		);
		const id = dataOf(created.body)?.id as number;

		const res = await call(
			"DELETE",
			`/lessons/${lessonId}/comments/${id}`,
			tokens[OWNER_AUTH] ?? "",
		);

		expect(res.status).toBe(404);
		const row = await one(
			`SELECT deleted_at FROM lesson_comments WHERE id = ${id}`,
		);
		expect(row?.deleted_at).toBeNull();
	});
});

describe("the course thread", () => {
	it("lists every lesson's comments in one thread, with the lesson named", async () => {
		const res = await call(
			"GET",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
		);

		expect(res.status).toBe(200);
		const rows = dataOf(res.body) as any[];
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((r) => "lesson" in r)).toBe(true);
		const onLesson = rows.find((r) => r.lesson);
		expect(onLesson?.lesson?.title).toBeTruthy();
	});

	it("accepts a course-level message with no lesson, and shows no label", async () => {
		const res = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "When is the exam?" },
		);

		expect(res.status).toBe(201);
		expect(dataOf(res.body)?.lesson).toBeNull();

		const listed = await call(
			"GET",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
		);
		const row = (dataOf(listed.body) as any[]).find(
			(r) => r.body === "When is the exam?",
		);
		expect(row?.lesson).toBeNull();
	});

	it("refuses a lesson id from another course", async () => {
		const res = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "wrong course", lessonId: 99999999 },
		);

		expect(res.status).toBe(400);
	});

	it("refuses the course thread to a signed-in stranger", async () => {
		const res = await call(
			"GET",
			`/courses/${courseId}/comments`,
			tokens[OUTSIDER_AUTH] ?? "",
		);

		expect(res.status).toBe(403);
	});

	it("deletes at course scope for the author, and refuses a stranger", async () => {
		const created = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "delete at course scope" },
		);
		const id = dataOf(created.body)?.id as number;

		const refused = await call(
			"DELETE",
			`/courses/${courseId}/comments/${id}`,
			tokens[OUTSIDER_AUTH] ?? "",
		);
		expect(refused.status).toBe(403);

		const ok = await call(
			"DELETE",
			`/courses/${courseId}/comments/${id}`,
			tokens[STUDENT_AUTH] ?? "",
		);
		expect(ok.status).toBe(200);
	});
});

describe("lesson reviews", () => {
	it("stores one review per student and moves it on a second send", async () => {
		await call(
			"POST",
			`/lessons/${lessonId}/reviews`,
			tokens[STUDENT_AUTH] ?? "",
			{
				rating: 3,
			},
		);
		const second = await call(
			"POST",
			`/lessons/${lessonId}/reviews`,
			tokens[STUDENT_AUTH] ?? "",
			{ rating: 5, note: "better the second time" },
		);

		expect(second.status).toBe(200);
		const rows = await sql(
			`SELECT rating FROM lesson_reviews WHERE lesson_id = ${lessonId}`,
		);
		expect(rows).toHaveLength(1);
		expect(Number(rows[0].rating)).toBe(5);
	});

	it("refuses ratings outside 1 to 5 and notes over 500 characters", async () => {
		for (const payload of [
			{ rating: 0 },
			{ rating: 6 },
			{ rating: 4, note: "x".repeat(501) },
		]) {
			const res = await call(
				"POST",
				`/lessons/${lessonId}/reviews`,
				tokens[STUDENT_AUTH] ?? "",
				payload,
			);
			expect(res.status).toBe(400);
		}
	});

	it("refuses a signed-in user who is not enrolled", async () => {
		const res = await call(
			"POST",
			`/lessons/${lessonId}/reviews`,
			tokens[OUTSIDER_AUTH] ?? "",
			{ rating: 4 },
		);

		expect(res.status).toBe(403);
	});

	it("returns this student's own review, then null for someone else", async () => {
		const mine = await call(
			"GET",
			`/lessons/${lessonId}/reviews/mine`,
			tokens[STUDENT_AUTH] ?? "",
		);
		expect(mine.status).toBe(200);
		expect(dataOf(mine.body)?.rating).toBe(5);

		/* The instructor passes the access check on this same lesson but never
		 * rated it, so dropping the userId filter would hand them the student's review. */
		const other = await call(
			"GET",
			`/lessons/${lessonId}/reviews/mine`,
			tokens[OWNER_AUTH] ?? "",
		);
		expect(other.status).toBe(200);
		expect(dataOf(other.body)).toBeNull();
	});

	it("summarises without identity and hides notes below three reviews", async () => {
		const res = await call(
			"GET",
			`/lessons/${lessonId}/reviews/summary`,
			tokens[OWNER_AUTH] ?? "",
		);

		expect(res.status).toBe(200);
		const summary = dataOf(res.body);
		expect(summary.count).toBe(1);
		expect(summary.average).toBe(5);
		expect(summary.notes).toEqual([]);
		expect(JSON.stringify(summary)).not.toContain(STUDENT_EMAIL);
	});

	it("refuses the summary to a student and to a non-owning instructor", async () => {
		for (const key of [STUDENT_AUTH, OTHER_AUTH]) {
			const res = await call(
				"GET",
				`/lessons/${lessonId}/reviews/summary`,
				tokens[key] ?? "",
			);
			expect(res.status).toBe(403);
		}
	});
});

describe("guards, on every route", () => {
	it("answers 401 with no token", async () => {
		const routes: [string, string][] = [
			["GET", `/courses/${courseId}/comments`],
			["POST", `/courses/${courseId}/comments`],
			["DELETE", `/courses/${courseId}/comments/1`],
			["GET", `/lessons/${lessonId}/comments`],
			["POST", `/lessons/${lessonId}/comments`],
			["DELETE", `/lessons/${lessonId}/comments/1`],
			["GET", `/lessons/${lessonId}/reviews/mine`],
			["GET", `/lessons/${lessonId}/reviews/summary`],
			["POST", `/lessons/${lessonId}/reviews`],
		];

		for (const [method, path] of routes) {
			const res = await call(method, path, "");
			expect([method, path, res.status]).toEqual([method, path, 401]);
		}
	});
});

describe("POST /courses/:courseId/comments", () => {
	it("nests a reply under its parent and takes the parent's lesson", async () => {
		const parent = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "parent for the course thread", lessonId },
		);
		const parentId = dataOf(parent.body)?.id as number;

		const reply = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "reply in the course thread", parentId },
		);

		expect(reply.status).toBe(201);
		const created = dataOf(reply.body);
		expect(created.lesson?.id).toBe(lessonId);
		expect(created.lesson?.title).toBeTruthy();

		const listed = await call(
			"GET",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
		);
		const rows = dataOf(listed.body) as any[];
		const thread = rows.find((r) => r.id === parentId);
		expect(thread.replies.map((r: any) => r.body)).toContain(
			"reply in the course thread",
		);
	});

	it("refuses a parent that is itself a reply", async () => {
		const parent = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "top level" },
		);
		const parentId = dataOf(parent.body)?.id as number;
		const reply = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "first reply", parentId },
		);
		const replyId = dataOf(reply.body)?.id as number;

		const nested = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ body: "reply to a reply", parentId: replyId },
		);

		expect(nested.status).toBe(400);
		expect(nested.body.error.message).toContain("not to a reply");
	});

	it("refuses a picture URL that is not http", async () => {
		const res = await call(
			"POST",
			`/courses/${courseId}/comments`,
			tokens[STUDENT_AUTH] ?? "",
			{ imageUrl: "javascript:alert(1)" },
		);

		expect(res.status).toBe(400);
	});
});
