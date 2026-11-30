import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendSuccessResponse } from "@/helpers/response/send-response";
import { ParentService } from "./parent.service";

export class ParentController {
	private static instance: ParentController;
	private readonly service = ParentService.getInstance();

	static getInstance(): ParentController {
		if (!this.instance) this.instance = new ParentController();
		return this.instance;
	}

	private get ids() {
		return {
			parentId: (c: Context) => Number(c.get("authData")?.id),
		};
	}

	createChild = async (c: Context) => {
		const body = await c.req.json();
		const data = await this.service.createChild(this.ids.parentId(c), body);
		return sendSuccessResponse(c, data, StatusCodes.CREATED);
	};

	resetPassword = async (c: Context) => {
		const body = await c.req.json();
		await this.service.resetChildPassword(
			this.ids.parentId(c),
			Number(c.req.param("linkId")),
			body.password,
		);
		/* @info - 204: a password never appears in a response body. */
		return c.body(null, StatusCodes.NO_CONTENT);
	};

	unlock = async (c: Context) => {
		await this.service.unlockChild(
			this.ids.parentId(c),
			Number(c.req.param("linkId")),
		);
		return c.body(null, StatusCodes.NO_CONTENT);
	};

	overview = async (c: Context) => {
		const data = await this.service.childOverview(
			this.ids.parentId(c),
			Number(c.req.param("linkId")),
		);
		return sendSuccessResponse(c, data);
	};

	listChildren = async (c: Context) => {
		const data = await this.service.listChildren(this.ids.parentId(c));
		return sendSuccessResponse(c, data);
	};
}
