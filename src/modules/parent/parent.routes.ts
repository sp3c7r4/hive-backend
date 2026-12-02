import { Hono } from "hono";
import { FILE_SIZES } from "@/constants/file-size";
import { ImageMimeType } from "@/enums";
import { FileUploadMiddleware } from "@/middlewares/upload";
import { JwtService, ZodEngine } from "@/services";
import { ParentController } from "./parent.controller";
import { requireDateOfBirth, requireParent } from "./parent.guard";
import { createChildSchema, resetChildPasswordSchema } from "./parent.schema";

export const parentRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();
const controller = ParentController.getInstance();
const upload = FileUploadMiddleware.getInstance();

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
/* @info - Link check first, then the upload, so a link that is not yours stores nothing. */
parentRouter.put(
	"/children/:linkId/avatar",
	controller.assertOwnLink,
	upload.single({
		fieldName: "avatar",
		keyFolder: "images/avatars",
		imageProfile: "avatar",
		sizeLimit: FILE_SIZES["5MB"],
		allowedTypes: [ImageMimeType.JPEG, ImageMimeType.PNG],
	}),
	controller.setAvatar,
);
parentRouter.post("/children/:linkId/unlock", controller.unlock);
parentRouter.get("/children/:linkId/overview", controller.overview);
