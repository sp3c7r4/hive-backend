import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { ConflictError } from "@/errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { lessons } from "@/modules/courses/course.model";
import { CourseService } from "@/modules/courses/course.service";

/**
 * @info - A lesson's type is not cosmetic: a quiz may be retaken and an assessment
 * may not, and the certificate gate grades them differently. The update route used
 * to accept a quiz <-> assessment change on a lesson that already held student
 * answers, which quietly turned a finished quiz into a one-shot assessment.
 *
 * The rule is one-directional: practice -> one attempt is refused once the lesson
 * holds attempts or sessions, because those answers would be graded as the single
 * attempt. One attempt -> practice is always allowed, since it only hands students
 * more tries. A change on an untouched lesson works both ways, and a save that
 * leaves the type alone is never blocked.
 *
 * Runs against the real database, like the other course suites.
 */
describe("changing a lesson's type", () => {
	const service = CourseService.getInstance();
	let db: ReturnType<typeof getDb>;

	const stamp = Date.now();
	const EMAIL = `typeguard-${stamp}@test.local`;
	const SLUG = `typeguard-${stamp}`;
	let instructorId: number;
	let auth: IAuthData;
	let moduleId: number;
	let answeredLesson: number;
	let untouchedLesson: number;
	let quizQuestionId: number;

	const cleanup = async () => {
		await db.execute(
			`DELETE FROM quiz_attempts WHERE lesson_id = ${answeredLesson ?? 0}`,
		);
		await db.execute(`DELETE FROM courses WHERE slug = '${SLUG}'`);
		await db.execute(`DELETE FROM users WHERE email = '${EMAIL}'`);
	};

	const typeOf = async (lessonId: number) => {
		const [row] = await db
			.select({ type: lessons.type })
			.from(lessons)
			.where(eq(lessons.id, lessonId))
			.limit(1);
		return row?.type;
	};

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		db = getDb();

		const user = await db.execute(
			`INSERT INTO users (first_name, last_name, email, onboarded)
			 VALUES ('Type', 'Guard', '${EMAIL}', true) RETURNING id`,
		);
		instructorId = Number((user.rows[0] as { id: number }).id);
		auth = {
			id: instructorId,
			roles: ["instructor"],
			email: EMAIL,
		} as unknown as IAuthData;

		/* @info - A course needs a community to live in, so the fixture borrows any
		 * existing one rather than creating a community it would have to tear down. */
		const anyCommunity = await db.execute(
			`SELECT id FROM communities ORDER BY id LIMIT 1`,
		);
		const communityId = Number(
			(anyCommunity.rows[0] as { id: number } | undefined)?.id ?? 0,
		);

		const course = await db.execute(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status, category, price)
			 VALUES (${instructorId}, ${communityId}, 'Type Guard', '${SLUG}', 'draft', 'test', 0)
			 RETURNING id`,
		);
		const courseId = Number((course.rows[0] as { id: number }).id);

		const mod = await db.execute(
			`INSERT INTO modules (course_id, title) VALUES (${courseId}, 'Module') RETURNING id`,
		);
		moduleId = Number((mod.rows[0] as { id: number }).id);

		const answered = await db.execute(
			`INSERT INTO lessons (module_id, title, type) VALUES (${moduleId}, 'Answered', 'quiz') RETURNING id`,
		);
		answeredLesson = Number((answered.rows[0] as { id: number }).id);
		const untouched = await db.execute(
			`INSERT INTO lessons (module_id, title, type) VALUES (${moduleId}, 'Untouched', 'quiz') RETURNING id`,
		);
		untouchedLesson = Number((untouched.rows[0] as { id: number }).id);

		const question = await db.execute(
			`INSERT INTO quiz_questions (lesson_id, text, correct_answer)
			 VALUES (${answeredLesson}, 'Q1', 'A') RETURNING id`,
		);
		quizQuestionId = Number((question.rows[0] as { id: number }).id);
		/* @info - The student's answers are gone, which is the interesting case: the
		 * gate is about work that existed once, and a teacher clearing attempts must
		 * not silently unlock the rebuild. */
		await db.execute(
			`INSERT INTO quiz_attempts (user_id, lesson_id, question_id, selected_answer, is_correct)
			 VALUES (${instructorId}, ${answeredLesson}, ${quizQuestionId}, 'A', true)`,
		);
	});

	afterAll(async () => {
		await db.execute(
			`DELETE FROM quiz_attempts WHERE lesson_id IN (${answeredLesson ?? 0}, ${untouchedLesson ?? 0})`,
		);
		await db.execute(
			`DELETE FROM quiz_questions WHERE lesson_id IN (${answeredLesson ?? 0}, ${untouchedLesson ?? 0})`,
		);
		await cleanup();
	});

	it("refuses quiz -> assessment once the lesson has attempts", async () => {
		await expect(
			service.updateLesson(auth, answeredLesson, { type: "assessment" } as any),
		).rejects.toBeInstanceOf(ConflictError);

		expect(await typeOf(answeredLesson)).toBe("quiz");
	});

	it("always allows assessment -> quiz: the way back only gives more tries", async () => {
		await db.execute(
			`UPDATE lessons SET type = 'assessment' WHERE id = ${answeredLesson}`,
		);

		const updated = await service.updateLesson(auth, answeredLesson, {
			type: "quiz",
		} as any);

		expect(updated?.type).toBe("quiz");
		expect(await typeOf(answeredLesson)).toBe("quiz");
	});

	it("still saves a lesson that leaves the type alone", async () => {
		const updated = await service.updateLesson(auth, answeredLesson, {
			title: "Answered Retitled",
		} as any);

		expect(updated?.title).toBe("Answered Retitled");
	});

	it("still changes the type of a lesson nobody has answered", async () => {
		const updated = await service.updateLesson(auth, untouchedLesson, {
			type: "assessment",
		} as any);

		expect(updated?.type).toBe("assessment");
	});

	it("names the reason, not a bare 409", async () => {
		await expect(
			service.updateLesson(auth, answeredLesson, { type: "assessment" } as any),
		).rejects.toThrow(/already practised this lesson/);
	});
});
