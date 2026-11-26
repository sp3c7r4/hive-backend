import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { StatusCodes } from "http-status-codes";
import { sendErrorResponse } from "@/helpers/response/send-response";
import { requireInstructor } from "@/middlewares/auth";
import { JwtService, ZodEngine } from "@/services";
import { QuizController } from "./quiz.controller";
import { QuizImportMessages } from "./quiz.message";
import {
	assessmentAutosaveSchema,
	assessmentResetSchema,
	createQuizQuestionSchema,
	quizSubmissionSchema,
	updateQuizQuestionSchema,
} from "./quiz.schema";

export const quizRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = QuizController.getInstance();

/* Student: submit quiz */
quizRouter.post(
	"/attempts",
	jwt.validateToken,
	zod.validate.body(quizSubmissionSchema),
	controller.submit,
);

/* Instructor: quiz results per course (must be before :lessonId) */
quizRouter.get(
	"/attempts/course/:courseId",
	jwt.validateToken,
	requireInstructor,
	controller.listByCourse,
);

/* Student: view attempts */
quizRouter.get(
	"/attempts/:lessonId",
	jwt.validateToken,
	controller.getAttempts,
);

/* Student: autosave one answer. Assessment lessons only, and only while the
 * attempt is open — no score and no correctness comes back, so it cannot be used
 * as an answer oracle. */
quizRouter.post(
	"/attempts/autosave",
	jwt.validateToken,
	zod.validate.body(assessmentAutosaveSchema),
	controller.autosaveAttempt,
);

/* Student: assessment attempt — start (idempotent) and read state */
quizRouter.post(
	"/lessons/:lessonId/assessment/start",
	jwt.validateToken,
	controller.startAssessment,
);

quizRouter.get(
	"/lessons/:lessonId/assessment/session",
	jwt.validateToken,
	controller.getAssessmentSession,
);

/* Instructor: reset one student's attempt. Ownership-checked; this is also what
 * lifts the question lock. */
quizRouter.post(
	"/lessons/:lessonId/assessment/reset",
	jwt.validateToken,
	requireInstructor,
	zod.validate.body(assessmentResetSchema),
	controller.resetAssessmentAttempt,
);

/* Student: fetch quiz questions (answers stripped) */
quizRouter.get(
	"/lessons/:lessonId/take",
	jwt.validateToken,
	controller.getLessonQuestions,
);

/* Instructor: Quiz Builder */
quizRouter.get(
	"/lessons/:lessonId/questions",
	jwt.validateToken,
	requireInstructor,
	controller.listQuestions,
);

quizRouter.post(
	"/lessons/:lessonId/questions",
	jwt.validateToken,
	requireInstructor,
	zod.validate.body(createQuizQuestionSchema),
	controller.createQuestion,
);

/* Instructor: preview and import a lesson's questions from a CSV or XLSX file.
 * Preview writes nothing; both answer the same body shape. */

/** @info - 2 MB of file plus multipart overhead. The service re-checks the file
 * size exactly; this stops the oversized body from being buffered at all, and runs
 * before ownership or parse, so a wrong file costs one header comparison. */
const IMPORT_BODY_LIMIT = 2 * 1024 * 1024 + 8 * 1024;
const importBodyLimit = bodyLimit({
	maxSize: IMPORT_BODY_LIMIT,
	onError: (c) =>
		sendErrorResponse(
			c,
			{ message: QuizImportMessages.TOO_LARGE },
			StatusCodes.BAD_REQUEST,
		),
});

quizRouter.post(
	"/lessons/:lessonId/questions/import/preview",
	jwt.validateToken,
	requireInstructor,
	importBodyLimit,
	controller.previewQuestionImport,
);

quizRouter.post(
	"/lessons/:lessonId/questions/import",
	jwt.validateToken,
	requireInstructor,
	importBodyLimit,
	controller.importQuestions,
);

/* Instructor: the question-import template, generated from the import's own columns.
 * Registered BEFORE the `:questionId` routes, or `import-template` is read as an id. */
quizRouter.get(
	"/questions/import-template",
	jwt.validateToken,
	requireInstructor,
	controller.importTemplate,
);

quizRouter.get(
	"/questions/:questionId",
	jwt.validateToken,
	requireInstructor,
	controller.getQuestion,
);

quizRouter.patch(
	"/questions/:questionId",
	jwt.validateToken,
	requireInstructor,
	zod.validate.body(updateQuizQuestionSchema),
	controller.updateQuestion,
);

quizRouter.delete(
	"/questions/:questionId",
	jwt.validateToken,
	requireInstructor,
	controller.deleteQuestion,
);
