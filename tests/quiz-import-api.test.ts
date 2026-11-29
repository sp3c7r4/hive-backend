import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import {
	QuizImportMessages,
	QuizMessages,
} from "@/modules/assessments/quiz.message";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - The import routes, end to end against a real database.
 *
 * The contract under test is the route chain, not one function: guard order, the
 * preview writing nothing, the append positions, the caps, the bounded error list, and
 * the assessment lock that the single-question editor already obeys. Every status
 * assertion also asserts the body, because a missing route answers 404 from the router
 * and would otherwise look like an ownership refusal.
 */

const OWNER_AUTH = "auth:quiz-import-owner";
const STRANGER_AUTH = "auth:quiz-import-stranger";
const STUDENT_AUTH = "auth:quiz-import-student";

const OWNER_EMAIL = "quiz.import.owner@hive.test";
const STRANGER_EMAIL = "quiz.import.stranger@hive.test";
const STUDENT_EMAIL = "quiz.import.student@hive.test";

const SLUG = "quiz-import-test-course";
const COMMUNITY_SLUG = "quiz-import-test-community";

const ROLE_REFUSED =
	"Instructor access required. Please select the instructor role first.";
const OWNERSHIP_REFUSED =
	"You can only access quiz content in your own courses";

const HEADER = "question,type,answer,options,explanation,points\n";

const csv = (...rows: string[]) => `${HEADER}${rows.join("\n")}\n`;

const validRows = [
	"What is 2+2?,multiple,Four,Two|Four,,2",
	"A promise can be awaited more than once.,truefalse,TRUE,,,1",
	"Node installs dependencies with npm ___.,fillblank,install,,,1",
];

let db: ReturnType<typeof getDb>;
let app: Hono;
let ownerToken: string;
let strangerToken: string;
let studentToken: string;

/** A lesson with two questions already, both at position 0. */
let fullLessonId: number;
let emptyLessonId: number;
let lockedAssessmentId: number;
let openAssessmentId: number;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	const allCourses = `(SELECT id FROM courses WHERE slug = '${SLUG}')`;
	const allModules = `(SELECT id FROM modules WHERE course_id IN ${allCourses})`;
	const allLessons = `(SELECT id FROM lessons WHERE module_id IN ${allModules})`;

	await sql(`DELETE FROM assessment_sessions WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM quiz_attempts WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM quiz_questions WHERE lesson_id IN ${allLessons}`);
	await sql(`DELETE FROM lessons WHERE module_id IN ${allModules}`);
	await sql(`DELETE FROM modules WHERE course_id IN ${allCourses}`);
	await sql(`DELETE FROM courses WHERE slug = '${SLUG}'`);
	await sql(`DELETE FROM communities WHERE slug = '${COMMUNITY_SLUG}'`);
	await sql(
		`DELETE FROM users WHERE lower(email) IN ('${OWNER_EMAIL}', '${STRANGER_EMAIL}', '${STUDENT_EMAIL}')`,
	);
};

const postFile = (
	path: string,
	token: string | null,
	body: string | Buffer,
	name = "questions.csv",
	type = "text/csv",
) => {
	const form = new FormData();
	const blob =
		typeof body === "string"
			? new Blob([body], { type })
			: new Blob([new Uint8Array(body)], { type });
	form.append("file", blob, name);
	return app.request(`/api/v1/quiz${path}`, {
		method: "POST",
		body: form,
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});
};

const questionCount = async (lessonId: number) =>
	Number(
		(
			await one(
				`SELECT count(*) AS n FROM quiz_questions WHERE lesson_id = ${lessonId}`,
			)
		).n,
	);

const positions = async (lessonId: number) =>
	(
		await sql(
			`SELECT sort_order FROM quiz_questions WHERE lesson_id = ${lessonId} ORDER BY sort_order, id`,
		)
	).map((row) => Number(row.sort_order));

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
				`INSERT INTO communities (name, slug, owner_id) VALUES ('Quiz Import', '${COMMUNITY_SLUG}', ${ownerId}) RETURNING id`,
			)
		).id;

	const courseId = (
		await one(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status) VALUES (${ownerId}, ${communityId}, 'Quiz Import', '${SLUG}', 'published') RETURNING id`,
		)
	).id as number;

	const moduleId = (
		await one(
			`INSERT INTO modules (course_id, title, sort_order) VALUES (${courseId}, 'Module', 0) RETURNING id`,
		)
	).id as number;

	const mkLesson = async (title: string, type: string) =>
		(
			await one(
				`INSERT INTO lessons (module_id, title, type, status, sort_order) VALUES (${moduleId}, '${title}', '${type}', 'published', 0) RETURNING id`,
			)
		).id as number;

	fullLessonId = await mkLesson("Full quiz", "quiz");
	emptyLessonId = await mkLesson("Empty quiz", "quiz");
	lockedAssessmentId = await mkLesson("Locked assessment", "assessment");
	openAssessmentId = await mkLesson("Open assessment", "assessment");

	for (const text of ["Existing one", "Existing two"]) {
		await sql(
			`INSERT INTO quiz_questions (lesson_id, type, text, correct_answer, points, sort_order) VALUES (${fullLessonId}, 'fillblank', '${text}', 'x', 1, 0)`,
		);
	}

	await sql(
		`INSERT INTO assessment_sessions (user_id, lesson_id) VALUES (${studentId}, ${lockedAssessmentId})`,
	);

	const cache = CacheService.getInstance();
	for (const [key, id, email, roles] of [
		[OWNER_AUTH, ownerId, OWNER_EMAIL, ["instructor"]],
		[STRANGER_AUTH, strangerId, STRANGER_EMAIL, ["instructor"]],
		[STUDENT_AUTH, studentId, STUDENT_EMAIL, ["student"]],
	] as [string, number, string, string[]][]) {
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

describe("POST /quiz/lessons/:lessonId/questions/import/preview", () => {
	it("lists the questions the file would create and writes nothing", async () => {
		const before = await questionCount(fullLessonId);
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(200);
		expect(body.data.data.total).toBe(3);
		/* @info - Regression: the noun was said twice ("3 questions questions ...") */
		expect(body.data.message).toBe("3 questions ready to import");
		expect(body.data.data.rows[0]).toMatchObject({
			row: 2,
			question: {
				type: "multiple",
				text: "What is 2+2?",
				options: ["Two", "Four"],
				correctAnswer: "Four",
				points: 2,
			},
		});
		expect(body.data.data.rows[1].question.correctAnswer).toBe("true");
		expect(body.data.data.rows[1].question.options).toEqual([]);
		expect(await questionCount(fullLessonId)).toBe(before);
	});

	it("reports every bad row and writes nothing", async () => {
		const before = await questionCount(fullLessonId);
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv(
				"What?,multiple,Four,Two|Three,,1",
				"What?,essay,Four,,,1",
				"What?,fillblank,Four,Two|Three,,1",
			),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.errors).toEqual([
			{ row: 2, field: "answer", message: expect.any(String) },
			{ row: 3, field: "type", message: expect.any(String) },
			{ row: 4, field: "options", message: expect.any(String) },
		]);
		expect(body.error.errorsTruncated).toBe(0);
		expect(await questionCount(fullLessonId)).toBe(before);
	});

	it("reports at most 50 errors and counts the rest", async () => {
		const bad = Array.from({ length: 60 }, () => "What?,essay,Four,,,1");
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv(...bad),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.errors).toHaveLength(50);
		expect(body.error.errorsTruncated).toBe(10);
		/* @info - The summary counts every bad row, not the 50 that fit. */
		expect(body.error.message).toBe("60 rows could not be read");
	});

	it("refuses a header that does not match the template", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			"question,kind,answer\nWhat?,multiple,Four\n",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toContain("Invalid CSV headers");
		expect(body.error.message).toContain("type");
	});

	it("refuses a file with only a header", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			HEADER,
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.NO_ROWS);
	});

	it("refuses more than 500 rows", async () => {
		const rows = Array.from(
			{ length: 501 },
			(_, i) => `Q${i}?,fillblank,A,,,1`,
		);
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv(...rows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.TOO_MANY_ROWS);
	});

	it("refuses a file larger than 2 MB before parsing it", async () => {
		const huge = csv(`What?,fillblank,${"a".repeat(2 * 1024 * 1024)},,,1`);
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			huge,
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.TOO_LARGE);
	});

	it("refuses a file that is neither CSV nor XLSX", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			"not a spreadsheet",
			"questions.pdf",
			"application/pdf",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.WRONG_FILE_TYPE);
	});
});

describe("POST /quiz/lessons/:lessonId/questions/import", () => {
	it("appends the questions after the last position, in file order", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import`,
			ownerToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(200);
		expect(body.data.data.total).toBe(3);
		expect(await positions(fullLessonId)).toEqual([0, 0, 1, 2, 3]);
		expect(body.data.data.rows.map((r: any) => r.row)).toEqual([2, 3, 4]);
		expect(body.data.data.rows[0].question.id).toEqual(expect.any(Number));
	});

	it("starts at 0 on an empty lesson", async () => {
		const res = await postFile(
			`/lessons/${emptyLessonId}/questions/import`,
			ownerToken,
			csv(...validRows),
		);

		expect(res.status).toBe(200);
		expect(await positions(emptyLessonId)).toEqual([0, 1, 2]);
	});

	it("imports a workbook exactly like a CSV", async () => {
		const sheet = XLSX.utils.aoa_to_sheet([
			["question", "type", "answer", "options", "explanation", "points"],
			["From a workbook?", "fillblank", "yes", "", "", 1],
		]);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		const file = XLSX.write(book, {
			type: "buffer",
			bookType: "xlsx",
		}) as Buffer;

		const res = await postFile(
			`/lessons/${emptyLessonId}/questions/import`,
			ownerToken,
			file,
			"questions.xlsx",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(200);
		expect(body.data.data.total).toBe(1);
		expect(await positions(emptyLessonId)).toEqual([0, 1, 2, 3]);
	});

	it("writes nothing when one row is invalid", async () => {
		const before = await questionCount(emptyLessonId);
		const res = await postFile(
			`/lessons/${emptyLessonId}/questions/import`,
			ownerToken,
			csv("Good?,fillblank,A,,,1", "Bad?,essay,A,,,1"),
		);

		expect(res.status).toBe(400);
		expect(await questionCount(emptyLessonId)).toBe(before);
	});
});

describe("guards", () => {
	it("answers 401 without a token", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import`,
			null,
			csv(...validRows),
		);

		expect(res.status).toBe(401);
	});

	it("answers 403 for a student", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import`,
			studentToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(403);
		expect(body.error.message).toBe(ROLE_REFUSED);
	});

	it("answers 403 for another instructor", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import`,
			strangerToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(403);
		expect(body.error.message).toBe(OWNERSHIP_REFUSED);
	});

	it("answers 404 for an unknown lesson", async () => {
		const res = await postFile(
			"/lessons/99999999/questions/import",
			ownerToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(404);
		expect(body.error.message).toBe("Lesson not found");
	});

	it("imports into an assessment nobody has started, previewing first", async () => {
		const preview = await postFile(
			`/lessons/${openAssessmentId}/questions/import/preview`,
			ownerToken,
			csv(...validRows),
		);
		expect(preview.status).toBe(200);
		expect(await questionCount(openAssessmentId)).toBe(0);

		const res = await postFile(
			`/lessons/${openAssessmentId}/questions/import`,
			ownerToken,
			csv(...validRows),
		);
		expect(res.status).toBe(200);
		expect(await questionCount(openAssessmentId)).toBe(3);
	});

	it("answers 409 once the assessment has been started", async () => {
		const before = await questionCount(lockedAssessmentId);
		const res = await postFile(
			`/lessons/${lockedAssessmentId}/questions/import`,
			ownerToken,
			csv(...validRows),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(409);
		expect(body.error.message).toBe(QuizMessages.ASSESSMENT_LOCKED);
		expect(await questionCount(lockedAssessmentId)).toBe(before);
	});
});

describe("GET /quiz/questions/import-template", () => {
	it("answers a CSV with the exact header and one example row", async () => {
		const res = await app.request(
			"/api/v1/quiz/questions/import-template?format=csv",
			{ headers: { Authorization: `Bearer ${ownerToken}` } },
		);
		const text = await res.text();

		expect(res.status).toBe(200);
		expect(text.split(/\r?\n/)[0]).toBe(
			"question,type,answer,options,explanation,points",
		);
		expect(text.trim().split(/\r?\n/)).toHaveLength(2);
	});

	it("gives a template that imports with no errors", async () => {
		const template = await app.request(
			"/api/v1/quiz/questions/import-template?format=csv",
			{ headers: { Authorization: `Bearer ${ownerToken}` } },
		);
		const file = await template.text();
		const before = await questionCount(emptyLessonId);

		const res = await postFile(
			`/lessons/${emptyLessonId}/questions/import/preview`,
			ownerToken,
			file,
			"hive-question-template.csv",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(200);
		expect(body.data.data.total).toBe(1);
		expect(await questionCount(emptyLessonId)).toBe(before);
	});

	it("answers an XLSX for format=xlsx", async () => {
		const res = await app.request(
			"/api/v1/quiz/questions/import-template?format=xlsx",
			{ headers: { Authorization: `Bearer ${ownerToken}` } },
		);
		const buffer = Buffer.from(await res.arrayBuffer());
		const book = XLSX.read(buffer, { type: "buffer" });

		expect(res.status).toBe(200);
		expect(book.SheetNames).toHaveLength(1);
	});

	it("refuses an unknown format", async () => {
		const res = await app.request(
			"/api/v1/quiz/questions/import-template?format=pdf",
			{ headers: { Authorization: `Bearer ${ownerToken}` } },
		);

		expect(res.status).toBe(400);
	});

	it("answers 403 for a student", async () => {
		const res = await app.request(
			"/api/v1/quiz/questions/import-template?format=csv",
			{ headers: { Authorization: `Bearer ${studentToken}` } },
		);

		expect(res.status).toBe(403);
	});
});

describe("review fixes", () => {
	it("rejects a row with more columns than the header, naming the row", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv("What?,fillblank,A,,,1", "Extra?,multiple,X,A|B,,1,EXTRA"),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(
			"Row 3 has more columns than the header row",
		);
	});

	it("rejects duplicate options", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv("What?,multiple,A,A|B|A,,1"),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.errors[0]).toMatchObject({ row: 2, field: "options" });
	});

	it("rejects eleven options", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv("What?,multiple,A,A|B|C|D|E|F|G|H|I|J|K,,1"),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.errors[0]).toMatchObject({ row: 2, field: "options" });
	});

	it("rejects an answer longer than the column holds", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv(`What?,fillblank,${"x".repeat(501)},,,1`),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.errors[0]).toMatchObject({
			row: 2,
			field: "answer",
			message: "answer is longer than 500 characters",
		});
	});

	it("counts rows, not problems, in the summary", async () => {
		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			csv("?,fillblank,,A|B,,0"),
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe("1 row could not be read");
		expect(body.error.errors.length).toBeGreaterThan(1);
	});

	it("answers a header-only workbook with the no-rows message", async () => {
		const sheet = XLSX.utils.aoa_to_sheet([
			["question", "type", "answer", "options", "explanation", "points"],
		]);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		const file = XLSX.write(book, {
			type: "buffer",
			bookType: "xlsx",
		}) as Buffer;

		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			file,
			"questions.xlsx",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.NO_ROWS);
	});

	it("refuses an oversized workbook with the same message as a CSV", async () => {
		const rows: string[][] = [
			["question", "type", "answer", "options", "explanation", "points"],
		];
		for (let i = 0; i < 502; i += 1) {
			rows.push([`Q${i}`, "fillblank", "A", "", "", "1"]);
		}
		const sheet = XLSX.utils.aoa_to_sheet(rows);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		const file = XLSX.write(book, {
			type: "buffer",
			bookType: "xlsx",
		}) as Buffer;

		const res = await postFile(
			`/lessons/${fullLessonId}/questions/import/preview`,
			ownerToken,
			file,
			"questions.xlsx",
		);
		const body = (await res.json()) as any;

		expect(res.status).toBe(400);
		expect(body.error.message).toBe(QuizImportMessages.TOO_MANY_ROWS);
	});
});
