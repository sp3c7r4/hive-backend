import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendErrorResponse, sendSuccessResponse } from "@/helpers";
import { clientIp } from "@/helpers/client-ip.helper";
import { exportFileName } from "@/helpers/csv.helper";
import { buildCsv, buildSummary } from "./forms.export";
import { contentDispositionFor } from "./forms.files";
import { FormFilesService } from "./forms.files.service";
import { FormFieldErrors } from "./forms.message";
import { FormsService } from "./forms.service";

const ownerId = (c: Context): number => c.get("authData").id;
const idParam = (c: Context, name = "id") => Number(c.req.param(name));

/** @info - The body as Zod parsed it (unknown keys stripped), not the raw request JSON. */
const validBody = <T = never>(c: Context): T =>
	c.req.valid("json" as never) as T;

export class FormsController {
	private static instance: FormsController;
	static getInstance(): FormsController {
		if (!this.instance) this.instance = new FormsController();
		return this.instance;
	}
	private service = FormsService.getInstance();
	private files = FormFilesService.getInstance();
	private constructor() {}

	/* Owner */

	create = async (c: Context) => {
		const { title } = await c.req.json();
		return sendSuccessResponse(
			c,
			await this.service.create(ownerId(c), title),
			StatusCodes.CREATED,
		);
	};

	duplicate = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.duplicate(ownerId(c), idParam(c)),
			StatusCodes.CREATED,
		);

	list = async (c: Context) =>
		sendSuccessResponse(c, await this.service.list(ownerId(c)));

	get = async (c: Context) =>
		sendSuccessResponse(c, await this.service.get(ownerId(c), idParam(c)));

	update = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.update(ownerId(c), idParam(c), await c.req.json()),
		);

	publish = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.setStatus(ownerId(c), idParam(c), "published"),
		);

	unpublish = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.setStatus(ownerId(c), idParam(c), "draft"),
		);

	remove = async (c: Context) => {
		await this.service.remove(ownerId(c), idParam(c));
		return sendSuccessResponse(c, { deleted: true });
	};

	responses = async (c: Context) => {
		const page = Number(c.req.query("page") ?? 1);
		const limit = Number(c.req.query("limit") ?? 25);
		return sendSuccessResponse(
			c,
			await this.service.listResponses(ownerId(c), idParam(c), page, limit),
		);
	};

	deleteResponse = async (c: Context) => {
		await this.service.deleteResponse(
			ownerId(c),
			idParam(c),
			idParam(c, "rid"),
		);
		return sendSuccessResponse(c, { deleted: true });
	};

	deleteAllResponses = async (c: Context) => {
		await this.service.deleteAllResponses(ownerId(c), idParam(c));
		return sendSuccessResponse(c, { deleted: true });
	};

	summary = async (c: Context) => {
		const { form, rows } = await this.service.allResponses(
			ownerId(c),
			idParam(c),
		);
		return sendSuccessResponse(c, buildSummary(form, rows));
	};

	export = async (c: Context) => {
		const { form, rows } = await this.service.allResponses(
			ownerId(c),
			idParam(c),
		);
		const csv = buildCsv(form, rows, c.req.query("includeRemoved") === "true");
		return c.body(csv, StatusCodes.OK, {
			"Content-Type": "text/csv; charset=utf-8",
			"Content-Disposition": contentDispositionFor(
				exportFileName(form.title, "responses"),
			),
		});
	};

	/* Public */

	publicGet = async (c: Context) =>
		sendSuccessResponse(c, await this.service.publicGet(c.req.param("slug")!));

	submit = async (c: Context) => {
		try {
			const data = await this.service.submit(
				c.req.param("slug")!,
				clientIp(c),
				validBody(c),
			);
			return sendSuccessResponse(c, data, StatusCodes.CREATED);
		} catch (error) {
			if (error instanceof FormFieldErrors)
				return sendErrorResponse(c, error.fields, StatusCodes.BAD_REQUEST);
			throw error;
		}
	};

	presignFile = async (c: Context) => {
		try {
			return sendSuccessResponse(
				c,
				await this.service.presignFile(
					c.req.param("slug")!,
					clientIp(c),
					validBody(c),
				),
				StatusCodes.CREATED,
			);
		} catch (error) {
			if (error instanceof FormFieldErrors)
				return sendErrorResponse(c, error.fields, StatusCodes.BAD_REQUEST);
			throw error;
		}
	};

	confirmFile = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.confirmFile(
				c.req.param("slug")!,
				c.req.param("fileId")!,
			),
		);

	discardFile = async (c: Context) => {
		await this.service.discardFile(
			c.req.param("slug")!,
			c.req.param("fileId")!,
		);
		return sendSuccessResponse(c, { deleted: true });
	};

	/* Owner file link (spec 2026-12-10 D10) */

	fileLink = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.files.ownerLink(ownerId(c), c.req.param("fileId")!),
		);

	editRead = async (c: Context) => {
		const body = validBody<{ token: string }>(c);
		return sendSuccessResponse(
			c,
			await this.service.editRead(
				c.req.param("slug")!,
				clientIp(c),
				body.token,
			),
		);
	};

	editSave = async (c: Context) => {
		try {
			return sendSuccessResponse(
				c,
				await this.service.editSave(
					c.req.param("slug")!,
					clientIp(c),
					validBody(c),
				),
			);
		} catch (error) {
			if (error instanceof FormFieldErrors)
				return sendErrorResponse(c, error.fields, StatusCodes.BAD_REQUEST);
			throw error;
		}
	};
}
