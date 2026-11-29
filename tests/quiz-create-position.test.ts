import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - Where a hand-added question lands, and that two adds at the same moment
 * cannot land on the same position.
 *
 * Route-level, real Postgres. Before this, every question created through the form
 * carried the column default `sort_order = 0`, so the list only looked right because
 * it ties on id. The lock is the part worth pinning: without it both writers read the
 * same max and write the same position, which is legal on this table and therefore
 * silent.
 */

const OWNER_AUTH = "auth:quiz-position-owner";
const OWNER_EMAIL = "quiz.position@hive.test";
const SLUG = "quiz-position-test-course";
const COMMUNITY_SLUG = "quiz-position-test-community";

let db: ReturnType<typeof getDb>;
let app: Hono;
let ownerToken: string;
let lessonId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	const allCourses = `(SELECT id FROM courses WHERE slug = '${SLUG}')`;
	const allModules = `(SELECT id FROM modules WHERE course_id IN ${allCourses})`;
	const allLessons = `(SELECT id FROM lessons WHERE module_id IN ${allModules})`;

	await sql(`DELETE FROM quiz_questions WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM lessons WHERE module_id IN ${allModules}`);
	await sql(`DELETE FROM modules WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM courses WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM communities WHERE slug = '${COMMUNITY_SLUG}'`);
	await sql(`DELETE FROM users WHERE lower(email) = '${OWNER_EMAIL}'`);
};

const createQuestion = (body: Record<string, unknown>) =>
	app.request(`/api/v1/quiz/lessons/${lessonId}/questions`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${ownerToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			type: "fillblank",
			text: "Question?",
			correctAnswer: "answer",
			...body,
		}),
	});

const created = async (body: Record<string, unknown>) => {
	const res = await createQuestion(body);
	const json = (await res.json()) as any;
	return {
		status: res.status,
		sortOrder: json?.data?.data?.sortOrder,
		id: json?.data?.data?.id,
	};
};

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	ownerToken = JwtService.getInstance().generateToken(OWNER_AUTH);

	const ownerId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Quiz', 'Owner', '${OWNER_EMAIL}', true) RETURNING id`,
		)
	).id as number;
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${ownerId}, 'instructor')`,
	);

	const existingCommunity = await one(
		`SELECT id FROM communities ORDER BY id LIMIT 1`,
	);
	const communityId =
		existingCommunity?.id ??
		(
			await one(
				`INSERT INTO communities (name, slug, owner_id) VALUES ('Quiz Position', '${COMMUNITY_SLUG}', ${ownerId}) RETURNING id`,
			)
		).id;

	const courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ownerId}, ${communityId}, 'Quiz Position', '${SLUG}', 'published') RETURNING id`,
		)
	).id as number;

	const moduleId = (
		await one(
			`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, 'Module', 0) RETURNING id`,
		)
	).id as number;

	lessonId = (
		await one(
			`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, 'Quiz', 'quiz', 'published', 0) RETURNING id`,
		)
	).id as number;

	await CacheService.getInstance().set(OWNER_AUTH, {
		id: ownerId,
		email: OWNER_EMAIL,
		firstName: "Quiz",
		roles: ["instructor"],
		isAuthenticated: true,
	});
});

afterAll(async () => {
	await CacheService.getInstance().delete(OWNER_AUTH);
	await cleanup();
});

describe("POST /quiz/lessons/:lessonId/questions position", () => {
	it("puts each new question after the last one", async () => {
		const first = await created({ text: "One?" });
		const second = await created({ text: "Two?" });
		const third = await created({ text: "Three?" });

		expect([first.sortOrder, second.sortOrder, third.sortOrder]).toEqual([
			0, 1, 2,
		]);
	});

	it("honours an explicit sortOrder", async () => {
		const res = await created({ text: "Pinned?", sortOrder: 7 });

		expect(res.status).toBe(201);
		expect(res.sortOrder).toBe(7);
	});

	it("gives two simultaneous creates two different positions", async () => {
		const [a, b] = await Promise.all([
			created({ text: "Concurrent A?" }),
			created({ text: "Concurrent B?" }),
		]);

		expect(a.status).toBe(201);
		expect(b.status).toBe(201);
		expect(a.sortOrder).not.toBe(b.sortOrder);
		expect([a.sortOrder, b.sortOrder].every((n) => (n ?? 0) >= 8)).toBe(true);
	});

	it("completes 25 creates and 25 updates on one lesson without exhausting the pool", async () => {
		/* @info - Every write takes the lesson-row lock inside its own transaction. If
		 * anything inside that transaction borrowed a second pooled connection, ten
		 * of these in flight would hold every connection and wait forever. */
		const createdRows = await Promise.all(
			Array.from({ length: 25 }, (_, i) => created({ text: `Pool ${i}?` })),
		);

		expect(createdRows.every((row) => row.status === 201)).toBe(true);

		const updates = await Promise.all(
			createdRows.map((row, i) =>
				app.request(`/api/v1/quiz/questions/${row.id}`, {
					method: "PATCH",
					headers: {
						Authorization: `Bearer ${ownerToken}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ text: `Pool ${i} edited?` }),
				}),
			),
		);

		expect(updates.every((res) => res.status === 200)).toBe(true);
	});

	it("returns the list in position order", async () => {
		const res = await app.request(
			`/api/v1/quiz/lessons/${lessonId}/questions`,
			{
				headers: { Authorization: `Bearer ${ownerToken}` },
			},
		);
		const json = (await res.json()) as any;
		const rows = (json?.data?.data ?? []) as { sortOrder: number }[];

		const positions = rows.map((row) => row.sortOrder);
		expect(positions).toEqual([...positions].sort((x, y) => x - y));
	});
});
