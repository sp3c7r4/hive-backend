import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { StatusCodes } from "http-status-codes";
import { sendErrorResponse } from "@/helpers";
import { requireInstructor } from "@/middlewares/auth/guards";
import { JwtService, ZodEngine } from "@/services";
import { FormsController } from "./forms.controller";
import {
	createFormSchema,
	editReadSchema,
	editSaveSchema,
	listResponsesSchema,
	presignFileSchema,
	submitResponseSchema,
	updateFormSchema,
} from "./forms.schema";
import { LIMITS } from "./forms.types";

const controller = FormsController.getInstance();
const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();

/**
 * @info - Mounted at /forms/public, and registered BEFORE formsRouter in routes/router.ts: the
 * instructor router below ends in a token guard on "*", which would otherwise answer 401 to
 * every visitor. No JWT here; the slug is the capability, and a draft, a deleted form and an
 * unknown slug all answer the same 404. These bodies carry respondents' personal data, so they
 * use the quiet validator and nothing from a body is ever logged (AC40).
 */
export const formsPublicRouter = new Hono({ strict: true });

const answersBodyLimit = bodyLimit({
	maxSize: LIMITS.bodyBytes,
	onError: (c) =>
		sendErrorResponse(
			c,
			{ message: "That submission is too large." },
			StatusCodes.REQUEST_TOO_LONG,
		),
});

formsPublicRouter.get("/:slug", controller.publicGet);
formsPublicRouter.post(
	"/:slug/responses",
	answersBodyLimit,
	zod.validate.bodyQuiet(submitResponseSchema),
	controller.submit,
);
/* @info - Spec 2026-12-10: file upload question. Slug is the capability; a file id is 128 random bits.
 * Presign carries a file name, so it uses the quiet validator like the other respondent routes. */
formsPublicRouter.post(
	"/:slug/files/presign",
	bodyLimit({
		maxSize: LIMITS.presignBodyBytes,
		onError: (c) =>
			sendErrorResponse(
				c,
				{ message: "That request is too large." },
				StatusCodes.REQUEST_TOO_LONG,
			),
	}),
	zod.validate.bodyQuiet(presignFileSchema),
	controller.presignFile,
);
formsPublicRouter.post("/:slug/files/:fileId/confirm", controller.confirmFile);
formsPublicRouter.delete("/:slug/files/:fileId", controller.discardFile);
/* @info - D19 edit response. POST reads and PUT saves; both carry the token in the body. */
formsPublicRouter.post(
	"/:slug/edit",
	bodyLimit({
		maxSize: LIMITS.editReadBodyBytes,
		onError: (c) =>
			sendErrorResponse(
				c,
				{ message: "That request is too large." },
				StatusCodes.REQUEST_TOO_LONG,
			),
	}),
	zod.validate.bodyQuiet(editReadSchema),
	controller.editRead,
);
formsPublicRouter.put(
	"/:slug/edit",
	answersBodyLimit,
	zod.validate.bodyQuiet(editSaveSchema),
	controller.editSave,
);

/** @info - Mounted at /forms. Instructors only; every handler also checks the form is theirs. */
export const formsRouter = new Hono({ strict: true });

formsRouter.use("*", jwt.validateToken, requireInstructor);

formsRouter.get("/", controller.list);
formsRouter.post("/", zod.validate.body(createFormSchema), controller.create);
/* @info - Specific paths before "/:id" so nothing is read as an id. */
/* @info - Spec 2026-12-10 D10: owner-only signed link; the file id is not a form id. */
formsRouter.get("/files/:fileId/link", controller.fileLink);
formsRouter.post("/:id/duplicate", controller.duplicate);
formsRouter.post("/:id/publish", controller.publish);
formsRouter.post("/:id/unpublish", controller.unpublish);
formsRouter.get(
	"/:id/responses",
	zod.validate.query(listResponsesSchema),
	controller.responses,
);
formsRouter.delete("/:id/responses/:rid", controller.deleteResponse);
formsRouter.delete("/:id/responses", controller.deleteAllResponses);
formsRouter.get("/:id/summary", controller.summary);
formsRouter.get("/:id/export", controller.export);
formsRouter.get("/:id", controller.get);
formsRouter.patch(
	"/:id",
	zod.validate.body(updateFormSchema),
	controller.update,
);
formsRouter.delete("/:id", controller.remove);
