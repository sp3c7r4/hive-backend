import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - A deleted lesson takes its quiz questions, attempts, sessions,
 * submissions and progress with it through the schema's cascade, and a deleted
 * module takes every lesson with it. Once a student has left work behind, the
 * delete is refused instead: the row is the only copy of that student's answer.
 *
 * Route-level, because the contract is the response the builder dialog shows
 * (409 plus counts), not one private method.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const OWNER_AUTH = "auth:delete-guard-owner";
const STUDENT_AUTH = "auth:delete-guard-student";
const OWNER_EMAIL = "delete.guard.owner@hive.test";
const STUDENT_EMAIL = "delete.guard.student@hive.test";
const SLUG = "delete-guard-course";
const COMMUNITY_SLUG = "delete-guard-community";

let db: ReturnType<typeof getDb>;
let app: Hono;
let ownerToken: string;
let studentToken: string;
let courseId: number;
let workModuleId: number;
let answersModuleId: number;
let cleanModuleId: number;
let liveModuleId: number;
let progressLessonId: number;
let answersLessonId: number;
let cleanLessonId: number;
let liveLessonId: number;
let liveSessionBuiltinId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	const allCourses = `(SELECT id FROM courses WHERE slug = '${SLUG}')`;
	const allModules = `(SELECT id FROM modules WHERE course_id IN ${allCourses})`;
	const allLessons = `(SELECT id FROM lessons WHERE module_id IN ${allModules})`;

	await sql(
		`DELETE FROM assignment_submissions WHERE lesson_id IN ${allLessons}`,
	);
	await sql(`DELETE FROM assessment_sessions WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM quiz_attempts WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM quiz_questions WHERE lesson_id IN ${allLessons}`);
	await sql(
		`DELETE FROM live_sessions WHERE host_id IN (SELECT id FROM users WHERE lower(email) IN ('${OWNER_EMAIL}', '${STUDENT_EMAIL}'))`,
	);
	await sql(
		`DELETE FROM live_sessions WHERE id IN (SELECT live_session_id FROM lessons WHERE id IN ${allLessons} AND live_session_id IS NOT NULL)`,
	);
	await sql(`DELETE FROM lessons WHERE module_id IN ${allModules}`);
	await sql(`DELETE FROM modules WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM enrollments WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM courses WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM communities WHERE slug = '${COMMUNITY_SLUG}'`);
	await sql(
		`DELETE FROM users WHERE lower(email) IN ('${OWNER_EMAIL}', '${STUDENT_EMAIL}')`,
	);
};

const del = async (path: string, token: string | null) => {
	const res = await app.request(`/api/v1${path}`, {
		method: "DELETE",
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});
	return { status: res.status, body: (await res.json()) as any };
};

const exists = async (table: string, id: number) =>
	Number(
		(await one(`SELECT count(*)::int AS n FROM ${table} WHERE id = ${id}`)).n,
	) === 1;

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	ownerToken = jwt.generateToken(OWNER_AUTH);
	studentToken = jwt.generateToken(STUDENT_AUTH);

	const ownerId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Own', 'Tester', '${OWNER_EMAIL}', true) RETURNING id`,
		)
	).id as number;
	const studentId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Stud', 'Tester', '${STUDENT_EMAIL}', true) RETURNING id`,
		)
	).id as number;

	for (const [userId, role] of [
		[ownerId, "instructor"],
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
				`INSERT INTO communities (name, slug, owner_id) VALUES ('Delete Guard', '${COMMUNITY_SLUG}', ${ownerId}) RETURNING id`,
			)
		).id;

	courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ownerId}, ${communityId}, 'Delete Guard', '${SLUG}', 'published') RETURNING id`,
		)
	).id as number;

	const mkModule = async (title: string, sortOrder: number) =>
		(
			await one(
				`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, '${title}', ${sortOrder}) RETURNING id`,
			)
		).id as number;
	const mkLesson = async (moduleId: number, title: string, sortOrder: number) =>
		(
			await one(
				`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, '${title}', 'text', 'published', ${sortOrder}) RETURNING id`,
			)
		).id as number;

	workModuleId = await mkModule("Work module", 0);
	answersModuleId = await mkModule("Answers module", 1);
	cleanModuleId = await mkModule("Clean module", 2);
	liveModuleId = await mkModule("Live module", 3);

	progressLessonId = await mkLesson(workModuleId, "Has progress", 0);
	cleanLessonId = await mkLesson(workModuleId, "Untouched", 1);
	answersLessonId = await mkLesson(answersModuleId, "Has answers", 0);
	await mkLesson(cleanModuleId, "Clean A", 0);
	await mkLesson(cleanModuleId, "Clean B", 1);
	liveLessonId = await mkLesson(liveModuleId, "Has a session", 0);

	/* One progress row, behind the enrollment the schema requires. */
	const enrollmentId = (
		await one(
			`INSERT INTO enrollments (user_id, course_id) VALUES (${studentId}, ${courseId}) RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO lesson_progress (enrollment_id, lesson_id, completed) VALUES (${enrollmentId}, ${progressLessonId}, true)`,
	);

	/* One attempt (needs a question), one started assessment, one submission. */
	const questionId = (
		await one(
			`INSERT INTO quiz_questions (lesson_id, type, text, correct_answer) VALUES (${answersLessonId}, 'multiple', 'Pick one', 'A') RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO quiz_attempts (user_id, lesson_id, question_id, is_correct) VALUES (${studentId}, ${answersLessonId}, ${questionId}, true)`,
	);
	await sql(
		`INSERT INTO assessment_sessions (user_id, lesson_id) VALUES (${studentId}, ${answersLessonId})`,
	);
	await sql(
		`INSERT INTO assignment_submissions (user_id, lesson_id, text) VALUES (${studentId}, ${answersLessonId}, 'my essay')`,
	);

	/* A live session hanging off the third module's lesson, with no student work. */
	liveSessionBuiltinId = (
		await one(
			`INSERT INTO live_sessions (kind, community_id, host_id, title, starts_at) VALUES ('native', ${communityId}, ${ownerId}, 'Guard session', now()) RETURNING id`,
		)
	).id as number;
	await sql(
		`UPDATE lessons SET live_session_id = ${liveSessionBuiltinId} WHERE id = ${liveLessonId}`,
	);

	const cache = CacheService.getInstance();
	await cache.set(OWNER_AUTH, {
		id: ownerId,
		email: OWNER_EMAIL,
		firstName: "Tester",
		roles: ["instructor"],
		isAuthenticated: true,
	});
	await cache.set(STUDENT_AUTH, {
		id: studentId,
		email: STUDENT_EMAIL,
		firstName: "Tester",
		roles: ["student"],
		isAuthenticated: true,
	});
});

afterAll(async () => {
	const cache = CacheService.getInstance();
	await cache.delete(OWNER_AUTH);
	await cache.delete(STUDENT_AUTH);
	await cleanup();
});

describe("DELETE /modules/:moduleId/lessons/:lessonId", () => {
	it("refuses a lesson with a student's progress and keeps every row", async () => {
		const res = await del(
			`/modules/${workModuleId}/lessons/${progressLessonId}`,
			ownerToken,
		);

		expect(res.status).toBe(409);
		expect(res.body.success).toBe(false);
		expect(res.body.error.message).toContain("1 progress record");
		expect(await exists("lessons", progressLessonId)).toBe(true);
		expect(
			(
				await one(
					`SELECT count(*)::int AS n FROM lesson_progress WHERE lesson_id = ${progressLessonId}`,
				)
			).n,
		).toBe(1);
	});

	it("names every kind of work the lesson holds", async () => {
		const res = await del(
			`/modules/${workModuleId}/lessons/${answersLessonId}`,
			ownerToken,
		);

		expect(res.status).toBe(409);
		const message = res.body.error.message;
		expect(message).toContain("1 quiz attempt");
		expect(message).toContain("1 assessment attempt");
		expect(message).toContain("1 submission");
		expect(await exists("lessons", answersLessonId)).toBe(true);
		expect(
			(
				await one(
					`SELECT count(*)::int AS n FROM assessment_sessions WHERE lesson_id = ${answersLessonId}`,
				)
			).n,
		).toBe(1);
	});

	it("deletes a lesson nobody has touched", async () => {
		const res = await del(
			`/modules/${workModuleId}/lessons/${cleanLessonId}`,
			ownerToken,
		);

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(await exists("lessons", cleanLessonId)).toBe(false);
	});

	it("still refuses a student and an anonymous caller before the work check", async () => {
		const asStudent = await del(
			`/modules/${workModuleId}/lessons/${cleanLessonId}`,
			studentToken,
		);
		const anonymous = await del(
			`/modules/${workModuleId}/lessons/${cleanLessonId}`,
			null,
		);

		expect(asStudent.status).toBe(403);
		expect(anonymous.status).toBe(401);
	});
});

describe("DELETE /modules/:id", () => {
	it("refuses a module whose lesson holds work, naming that lesson", async () => {
		const res = await del(`/modules/${answersModuleId}`, ownerToken);

		expect(res.status).toBe(409);
		expect(res.body.error.message).toContain('The lesson "Has answers"');
		expect(await exists("modules", answersModuleId)).toBe(true);
	});

	it("deletes a module with nothing to lose, lessons included", async () => {
		const lessonIds = (
			await sql(`SELECT id FROM lessons WHERE module_id = ${cleanModuleId}`)
		).map((r) => Number(r.id));
		expect(lessonIds).toHaveLength(2);

		const res = await del(`/modules/${cleanModuleId}`, ownerToken);

		expect(res.status).toBe(200);
		expect(await exists("modules", cleanModuleId)).toBe(false);
		for (const id of lessonIds) expect(await exists("lessons", id)).toBe(false);
	});

	it("discards the live sessions of the lessons it takes with it", async () => {
		const res = await del(`/modules/${liveModuleId}`, ownerToken);

		expect(res.status).toBe(200);
		const session = await one(
			`SELECT status, deleted_at FROM live_sessions WHERE id = ${liveSessionBuiltinId}`,
		);
		expect(session?.status).toBe("cancelled");
		expect(session?.deleted_at).not.toBeNull();
	});
});
