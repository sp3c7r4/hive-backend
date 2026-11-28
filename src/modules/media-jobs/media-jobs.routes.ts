import { Hono } from "hono";
import { requireInstructor } from "@/middlewares/auth";
import { JwtService, ZodEngine } from "@/services";
import { MediaJobController } from "./media-jobs.controller";
import { driveSourceSchema } from "./media-jobs.schema";

export const mediaJobsRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = MediaJobController.getInstance();

/* @info - Per route, never use("*"): this router is mounted at the app root. */
mediaJobsRouter.post(
	"/lessons/:lessonId/drive-source",
	jwt.validateToken,
	requireInstructor,
	zod.validate.body(driveSourceSchema),
	controller.driveSource,
);
mediaJobsRouter.post(
	"/lessons/:lessonId/convert-deck",
	jwt.validateToken,
	requireInstructor,
	controller.convertDeck,
);
mediaJobsRouter.get("/media-jobs/:id", jwt.validateToken, controller.status);
mediaJobsRouter.get(
	"/media-jobs/:id/stream",
	jwt.validateToken,
	controller.stream,
);
