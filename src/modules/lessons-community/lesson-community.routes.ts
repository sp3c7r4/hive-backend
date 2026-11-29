import { Hono } from "hono";
import { JwtService, ZodEngine } from "@/services";
import { LessonCommunityController } from "./lesson-community.controller";
import {
	createCourseCommentSchema,
	createLessonCommentSchema,
	createLessonReviewSchema,
} from "./lesson-community.schema";

export const lessonCommunityRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = LessonCommunityController.getInstance();

/* @info - `jwt.validateToken` is attached per route, never as `use("*")`: this
 * router is mounted at the root next to every other one, and a wildcard middleware
 * there would run the token check on every request in the app, including the
 * public certificate route and the landing page. */

/* Course thread: one list for the whole course, plus course-level messages. */
lessonCommunityRouter.get(
	"/courses/:courseId/comments",
	jwt.validateToken,
	controller.listCourseComments,
);
lessonCommunityRouter.post(
	"/courses/:courseId/comments",
	jwt.validateToken,
	zod.validate.body(createCourseCommentSchema),
	controller.createCourseComment,
);
lessonCommunityRouter.delete(
	"/courses/:courseId/comments/:commentId",
	jwt.validateToken,
	controller.deleteCourseComment,
);

/* Comments */
lessonCommunityRouter.get(
	"/lessons/:lessonId/comments",
	jwt.validateToken,
	controller.listComments,
);
lessonCommunityRouter.post(
	"/lessons/:lessonId/comments",
	jwt.validateToken,
	zod.validate.body(createLessonCommentSchema),
	controller.createComment,
);
lessonCommunityRouter.delete(
	"/lessons/:lessonId/comments/:commentId",
	jwt.validateToken,
	controller.deleteComment,
);

/* Reviews: `mine` and `summary` are declared before the bare POST nothing
 * shadows, but keep them above the param-free route for clarity. */
lessonCommunityRouter.get(
	"/lessons/:lessonId/reviews/mine",
	jwt.validateToken,
	controller.myReview,
);
lessonCommunityRouter.get(
	"/lessons/:lessonId/reviews/summary",
	jwt.validateToken,
	controller.reviewSummary,
);
lessonCommunityRouter.post(
	"/lessons/:lessonId/reviews",
	jwt.validateToken,
	zod.validate.body(createLessonReviewSchema),
	controller.saveReview,
);
