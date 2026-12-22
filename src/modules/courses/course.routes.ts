import { Hono } from "hono";
import { FILE_SIZES } from "@/constants/file-size";
import { ImageMimeType } from "@/enums";
import { requireInstructor } from "@/middlewares/auth";
import { FileUploadMiddleware } from "@/middlewares/upload";
import { JwtService, ZodEngine } from "@/services";
import { CourseController } from "./course.controller";
import {
	createCourseFormSchema,
	createLessonSchema,
	createModuleSchema,
	generateMeetingSchema,
	moveCourseCommunitySchema,
	reorderSchema,
	updateLessonSchema,
	updateModuleSchema,
} from "./course.schema";

export const courseRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const upload = FileUploadMiddleware.getInstance();
const controller = CourseController.getInstance();

/** @info - Public route: the landing page and Explore list published, public
 *          courses before anyone has signed in. Registered before the auth
 *          middleware below, which only applies to routes declared after it. */
courseRouter.get("/", controller.list);

/** @info - All other course routes require auth */
courseRouter.use("*", jwt.validateToken);

/** @info - Course CRUD */
courseRouter.post(
	"/",
	requireInstructor,
	zod.validate.formData(createCourseFormSchema),
	upload.single({
		fieldName: "coverImage",
		keyFolder: "images/covers",
		imageProfile: "cover",
		sizeLimit: FILE_SIZES["5MB"],
		allowedTypes: [ImageMimeType.JPEG, ImageMimeType.PNG, ImageMimeType.WEBP],
		optional: true,
	}),
	controller.create,
);
courseRouter.get("/mine", controller.mine);
courseRouter.get("/:idOrSlug", controller.get);
courseRouter.patch(
	"/:id",
	requireInstructor,
	upload.single({
		fieldName: "coverImage",
		keyFolder: "images/covers",
		imageProfile: "cover",
		sizeLimit: FILE_SIZES["5MB"],
		allowedTypes: [ImageMimeType.JPEG, ImageMimeType.PNG, ImageMimeType.WEBP],
		optional: true,
	}),
	controller.update,
);
courseRouter.delete("/:id", requireInstructor, controller.delete);
courseRouter.post("/:id/restore", requireInstructor, controller.restore);

/** @info - Moving a course between communities is its own route: the PATCH /:id
 * allowlist strips communityId (the mass-assignment hole), so the one column
 * that decides which community owns the course gets an explicit contract. */
courseRouter.patch(
	"/:id/community",
	requireInstructor,
	zod.validate.body(moveCourseCommunitySchema),
	controller.moveCommunity,
);

/** @info - Module routes nested under courses */
/* Instructor: the course leaderboard. Owned courses only — `requireInstructor`
 * answers "is this an instructor", never "is this their course", so the service
 * asserts ownership as well. */
courseRouter.get(
	"/:courseId/leaderboard",
	requireInstructor,
	controller.leaderboard,
);

courseRouter.get(
	"/:courseId/leaderboard/export",
	requireInstructor,
	controller.leaderboardExport,
);

courseRouter.get("/:courseId/modules", controller.listModules);
courseRouter.post(
	"/:courseId/modules",
	requireInstructor,
	zod.validate.body(createModuleSchema),
	controller.createModule,
);

/** @info - Bulk reorder for the course's modules. Registered next to the
 * collection it reorders; the service asserts ownership and the schema carries
 * the full id list, so the route adds no permission of its own. */
courseRouter.patch(
	"/:courseId/modules/order",
	requireInstructor,
	zod.validate.body(reorderSchema),
	controller.reorderModules,
);

/** @info - Live class meeting generation — instructor only */
courseRouter.post(
	"/:courseId/modules/:moduleId/lessons/:lessonId/generate-meeting",
	requireInstructor,
	zod.validate.body(generateMeetingSchema),
	controller.generateMeeting,
);

export const moduleRouter = new Hono({ strict: true });
moduleRouter.use("*", jwt.validateToken);

moduleRouter.patch(
	"/:id",
	requireInstructor,
	zod.validate.body(updateModuleSchema),
	controller.updateModule,
);
moduleRouter.delete("/:id", requireInstructor, controller.deleteModule);

/** @info - Lesson routes nested under modules */
/* @info - `/order` is registered BEFORE the `:lessonId` param routes on purpose:
 * otherwise PATCH /:moduleId/lessons/order matches `/:lessonId` with
 * lessonId = "order". Specific paths first, as in quiz.routes.ts. */
moduleRouter.patch(
	"/:moduleId/lessons/order",
	requireInstructor,
	zod.validate.body(reorderSchema),
	controller.reorderLessons,
);

moduleRouter.get("/:moduleId/lessons", controller.listLessons);
moduleRouter.post(
	"/:moduleId/lessons",
	requireInstructor,
	zod.validate.body(createLessonSchema),
	controller.createLesson,
);
moduleRouter.patch(
	"/:moduleId/lessons/:lessonId",
	requireInstructor,
	zod.validate.body(updateLessonSchema),
	controller.updateLesson,
);
moduleRouter.delete(
	"/:moduleId/lessons/:lessonId",
	requireInstructor,
	controller.deleteLesson,
);
