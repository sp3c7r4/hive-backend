import { eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import {
	assessmentSessions,
	assignmentSubmissions,
	quizAttempts,
} from "@/modules/assessments/assessment.model";
import { lessonProgress } from "@/modules/enrollments/enrollment.model";
import { lessons } from "./course.model";

/**
 * @info - Counts of the rows that a lesson delete would take with it through the
 * schema's cascade. They gate the delete because the lesson row is the only copy
 * of a student's answers; the counts also travel into the refusal message, so the
 * builder dialog can say what would have been lost.
 *
 * Kept out of the service so the ownership unit tests, which stub every
 * repository and never connect a database, can mock this one seam.
 */

export type StudentWork = {
	progress: number;
	attempts: number;
	sessions: number;
	submissions: number;
};

export const lessonStudentWork = async (
	lessonIds: number[],
): Promise<StudentWork> => {
	if (lessonIds.length === 0) {
		return { progress: 0, attempts: 0, sessions: 0, submissions: 0 };
	}
	const db = getDb();
	const countOf = (table: any, column: any) =>
		db
			.select({ n: sql<number>`count(*)::int` })
			.from(table)
			.where(inArray(column, lessonIds));
	const [progress, attempts, sessions, submissions] = await Promise.all([
		countOf(lessonProgress, lessonProgress.lessonId),
		countOf(quizAttempts, quizAttempts.lessonId),
		countOf(assessmentSessions, assessmentSessions.lessonId),
		countOf(assignmentSubmissions, assignmentSubmissions.lessonId),
	]);
	const n = (rows: { n: number }[]) => Number(rows[0]?.n ?? 0);
	return {
		progress: n(progress),
		attempts: n(attempts),
		sessions: n(sessions),
		submissions: n(submissions),
	};
};

/** The lessons a module delete would cascade into, in no particular order. */
export const moduleLessonRows = async (moduleId: number) =>
	getDb()
		.select({
			id: lessons.id,
			title: lessons.title,
			sessionId: lessons.liveSessionId,
		})
		.from(lessons)
		.where(eq(lessons.moduleId, moduleId));

const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** Empty string means no work, which is the only case a delete may proceed. */
export const studentWorkSummary = (work: StudentWork): string =>
	[
		work.progress &&
			plural(work.progress, "progress record", "progress records"),
		work.attempts && plural(work.attempts, "quiz attempt", "quiz attempts"),
		work.sessions &&
			plural(work.sessions, "assessment attempt", "assessment attempts"),
		work.submissions && plural(work.submissions, "submission", "submissions"),
	]
		.filter(Boolean)
		.join(", ");
