import { Hono } from "hono";
import { requireInstructor } from "@/middlewares/auth";
import { BrainController } from "@/modules/brain/brain.controller";
import { brainChatSchema } from "@/modules/brain/brain.schema";
import { JwtService, ZodEngine } from "@/services";
import { InstructorController } from "./instructor.controller";
import {
	instructorStatsQuerySchema,
	liveClassesQuerySchema,
} from "./instructor.schema";

export const instructorRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = InstructorController.getInstance();
const brain = BrainController.getInstance();

instructorRouter.use("*", jwt.validateToken, requireInstructor);

instructorRouter.get(
	"/stats",
	zod.validate.query(instructorStatsQuerySchema),
	controller.stats,
);

/* @info - Brain. The guards that can refuse run before the stream opens, so a 403
 * or a 429 stays a normal envelope the client already knows how to read. */
instructorRouter.post(
	"/brain/chat",
	zod.validate.body(brainChatSchema),
	brain.chat,
);

instructorRouter.get(
	"/live-classes",
	zod.validate.query(liveClassesQuerySchema),
	controller.liveClasses,
);
