import { Hono } from "hono";
import { requireInstructor } from "@/middlewares/auth/guards";
import { JwtService, ZodEngine } from "@/services";
import { MailController } from "./mail.controller";
import { listSchema, previewSchema, sendSchema } from "./mail.schema";

const controller = MailController.getInstance();
const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();

/**
 * @info - Hive Mail. Guards: token, instructor role, then the service checks the audience is
 * the sender's (community owner or admin, or course owner). Specific paths before `:id`.
 */
export const mailRouter = new Hono({ strict: true });

mailRouter.use("*", jwt.validateToken);
mailRouter.use("*", requireInstructor);
mailRouter.post(
	"/audience",
	zod.validate.body(previewSchema),
	controller.preview,
);
mailRouter.post("/messages", zod.validate.body(sendSchema), controller.send);
mailRouter.get("/messages", zod.validate.query(listSchema), controller.list);
mailRouter.get("/messages/:id", controller.get);
