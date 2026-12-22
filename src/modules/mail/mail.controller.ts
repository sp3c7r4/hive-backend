import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendSuccessResponse } from "@/helpers";
import { MailService } from "./mail.service";

const sender = (c: Context): number => c.get("authData").id;
const valid = <T = never>(c: Context, target: "json" | "query" = "json"): T =>
	c.req.valid(target as never) as T;

export class MailController {
	private static instance: MailController;
	static getInstance(): MailController {
		if (!this.instance) this.instance = new MailController();
		return this.instance;
	}
	private service = MailService.getInstance();
	private constructor() {}

	preview = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.preview(
				sender(c),
				valid<{ audience: any }>(c).audience,
			),
		);

	send = async (c: Context) => {
		const result = await this.service.send(sender(c), valid<any>(c));
		return sendSuccessResponse(
			c,
			result.data,
			result.created ? StatusCodes.ACCEPTED : StatusCodes.OK,
		);
	};

	list = async (c: Context) => {
		const { page, limit } = valid<{ page: number; limit: number }>(c, "query");
		return sendSuccessResponse(
			c,
			await this.service.list(sender(c), page, limit),
		);
	};

	get = async (c: Context) =>
		sendSuccessResponse(
			c,
			await this.service.get(sender(c), Number(c.req.param("id"))),
		);
}
