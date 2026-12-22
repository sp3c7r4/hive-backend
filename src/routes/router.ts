import { Hono } from "hono";
import { healthCheck } from "@/helpers";
import { adminRouter } from "@/modules/admin";
import { aiGradingRouter } from "@/modules/ai-grading";
import { aiTutorRouter } from "@/modules/ai-tutor";
import { quizRouter, submissionRouter } from "@/modules/assessments";
import { authRouter } from "@/modules/auth";
import { adminBlogRouter, blogRouter } from "@/modules/blog";
import { formsPublicRouter, formsRouter } from "@/modules/forms";
import { mailRouter } from "@/modules/mail";
import { calendarRouter } from "@/modules/calendar";
import { certificateRouter } from "@/modules/certificates";
import { communityRouter, memberRouter } from "@/modules/communities";
import { courseBuilderRouter } from "@/modules/course-builder";
import { courseRouter, moduleRouter } from "@/modules/courses";
import { earningsRouter } from "@/modules/earnings";
import { emailPreferencesRouter } from "@/modules/email-preferences";
import { enrollmentRouter } from "@/modules/enrollments";
import { googleDriveRouter } from "@/modules/google-drive";
import { instructorRouter } from "@/modules/instructor";
import { lessonCommunityRouter } from "@/modules/lessons-community";
import { liveJoinRouter, liveRouter } from "@/modules/live";
import { mediaJobsRouter } from "@/modules/media-jobs";
import { messagingRouter } from "@/modules/messaging";
import { notificationRouter } from "@/modules/notifications";
import { parentRouter } from "@/modules/parent";
import {
	adminWithdrawalRouter,
	instructorWithdrawalRouter,
	paymentRouter,
} from "@/modules/payment";
import { reviewRouter } from "@/modules/reviews";
import { searchRouter } from "@/modules/search";
import { studentRouter } from "@/modules/student";
import { testRouter } from "@/modules/test";
import { uploadRouter } from "@/modules/upload";
import { userRouter } from "@/modules/user/user.routes";
import { webhookRouter } from "./webhook.routes";

export const router = new Hono();

router.get("/", healthCheck);

router.route("/auth", authRouter);
router.route("/ai", courseBuilderRouter);
router.route("/ai", aiGradingRouter);
router.route("/courses", aiTutorRouter);
router.route("/certificates", certificateRouter);
router.route("/reviews", reviewRouter);
router.route("/student", studentRouter);
/* @info - Before /admin: Hono dispatches mounted prefixes in registration order, and the
 * admin router's own middleware would otherwise answer /admin/blog first. */
router.route("/admin/blog", adminBlogRouter);
router.route("/blog", blogRouter);
router.route("/email", emailPreferencesRouter);
/* @info - Public before instructor: formsRouter ends in a token guard on "*". */
router.route("/forms/public", formsPublicRouter);
router.route("/forms", formsRouter);
router.route("/mail", mailRouter);
router.route("/admin", adminRouter);
router.route("/communities", communityRouter);
router.route("/courses", courseRouter);
router.route("/enrollments", enrollmentRouter);
router.route("/instructor/earnings", earningsRouter);
router.route("/instructor", instructorRouter);
router.route("/parents", parentRouter);
router.route("/messages", messagingRouter);
router.route("/members", memberRouter);
router.route("/modules", moduleRouter);
router.route("/quiz", quizRouter);
router.route("/", lessonCommunityRouter);
router.route("/submissions", submissionRouter);
router.route("/test", testRouter);
/* @info - The public guest door before the JWT-protected router: `/live/*` puts
 * `jwt.validateToken` on every path, and these two must answer without an account. */
router.route("/live/join", liveJoinRouter);
router.route("/live", liveRouter);
router.route("/google-drive", googleDriveRouter);
router.route("/", mediaJobsRouter);
router.route("/calendar", calendarRouter);
router.route("/payment", paymentRouter);
router.route("/notifications", notificationRouter);
router.route("/search", searchRouter);
router.route("/instructor/withdrawals", instructorWithdrawalRouter);
router.route("/admin/withdrawals", adminWithdrawalRouter);
router.route("/upload", uploadRouter);
router.route("/user", userRouter);
router.route("/webhook", webhookRouter);
