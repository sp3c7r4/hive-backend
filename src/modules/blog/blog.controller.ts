import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendErrorResponse, sendSuccessResponse } from "@/helpers";
import { BlogFieldError, BlogMessages } from "./blog.message";
import { BlogService } from "./blog.service";

/** @info - A slug problem goes back as a field map (`{ slug: ... }`), the same shape Zod
 * returns, so the editor renders it under the field. Everything else uses the normal error
 * envelope. */
const fieldError = (c: Context, error: unknown): Response | null =>
	error instanceof BlogFieldError
		? sendErrorResponse(
				c,
				{ [error.field]: error.message },
				StatusCodes.BAD_REQUEST,
			)
		: null;

export class BlogController {
	private static instance: BlogController;

	static getInstance(): BlogController {
		if (!this.instance) this.instance = new BlogController();
		return this.instance;
	}

	private service = BlogService.getInstance();

	private constructor() {}

	/* Public */

	publicList = async (c: Context) => {
		const data = await this.service.publicList({
			page: Number(c.req.query("page") ?? 1),
			limit: Number(c.req.query("limit") ?? 10),
		});
		return sendSuccessResponse(c, data);
	};

	publicGet = async (c: Context) => {
		const data = await this.service.publicGetBySlug(c.req.param("slug")!);
		return sendSuccessResponse(c, data);
	};

	reactions = async (c: Context) => {
		const data = await this.service.reactionCounts(c.req.param("slug")!);
		return sendSuccessResponse(c, data);
	};

	toggleReaction = async (c: Context) => {
		const body = (await c.req.json()) as { emoji: string; visitorKey: string };
		const data = await this.service.toggleReaction(
			c.req.param("slug")!,
			body.emoji,
			body.visitorKey,
		);
		return sendSuccessResponse(c, data);
	};

	/* Admin */

	adminList = async (c: Context) => {
		const data = await this.service.adminList({
			page: Number(c.req.query("page") ?? 1),
			limit: Number(c.req.query("limit") ?? 20),
			status: c.req.query("status") as "draft" | "published" | undefined,
			search: c.req.query("search"),
		});
		return sendSuccessResponse(c, data);
	};

	adminGet = async (c: Context) => {
		const data = await this.service.adminGet(Number(c.req.param("id")));
		return sendSuccessResponse(c, data);
	};

	create = async (c: Context) => {
		try {
			const data = await this.service.create(await c.req.json());
			return sendSuccessResponse(
				c,
				{ message: BlogMessages.CREATED, data },
				StatusCodes.CREATED,
			);
		} catch (error) {
			const rejected = fieldError(c, error);
			if (rejected) return rejected;
			throw error;
		}
	};

	update = async (c: Context) => {
		try {
			const data = await this.service.update(
				Number(c.req.param("id")),
				await c.req.json(),
			);
			return sendSuccessResponse(c, { message: BlogMessages.UPDATED, data });
		} catch (error) {
			const rejected = fieldError(c, error);
			if (rejected) return rejected;
			throw error;
		}
	};

	remove = async (c: Context) => {
		await this.service.remove(Number(c.req.param("id")));
		return sendSuccessResponse(c, {
			message: BlogMessages.DELETED,
			data: null,
		});
	};
}
