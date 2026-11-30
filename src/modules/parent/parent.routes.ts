import { Hono } from "hono";
import { JwtService, ZodEngine } from "@/services";
import { ParentController } from "./parent.controller";
import { requireDateOfBirth, requireParent } from "./parent.guard";
import { createChildSchema, resetChildPasswordSchema } from "./parent.schema";

export const parentRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = ParentController.getInstance();

parentRouter.use("*", jwt.validateToken);
parentRouter.use("*", requireParent);
parentRouter.use("*", requireDateOfBirth);

/* @info - Specific paths before :linkId paths, as in quiz.routes.ts. */
parentRouter.post(
	"/children",
	zod.validate.body(createChildSchema),
	controller.createChild,
);
parentRouter.get("/children", controller.listChildren);
parentRouter.post(
	"/children/:linkId/reset-password",
	zod.validate.body(resetChildPasswordSchema),
	controller.resetPassword,
);
parentRouter.post("/children/:linkId/unlock", controller.unlock);
parentRouter.get("/children/:linkId/overview", controller.overview);
