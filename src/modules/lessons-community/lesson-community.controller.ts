import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendSuccessResponse } from "@/helpers/response/send-response";
import { LessonCommunityMessages } from "./lesson-community.message";
import { LessonCommunityService } from "./lesson-community.service";

export class LessonCommunityController {
	private static instance: LessonCommunityController;
	private readonly service = LessonCommunityService.getInstance();

	static getInstance(): LessonCommunityController {
		if (!LessonCommunityController.instance) {
			LessonCommunityController.instance = new LessonCommunityController();
		}
		return LessonCommunityController.instance;
	}

	listComments = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.listComments(authData, lessonId, {
			page: Number(c.req.query("page") ?? 1) || 1,
			limit: Math.min(Number(c.req.query("limit") ?? 20) || 20, 100),
		});
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.COMMENTS_FETCHED,
			data,
		});
	};

	createComment = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const input = await c.req.json();
		const data = await this.service.createComment(authData, lessonId, input);
		return sendSuccessResponse(
			c,
			{ message: LessonCommunityMessages.COMMENT_ADDED, data },
			StatusCodes.CREATED,
		);
	};

	deleteComment = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const commentId = Number(c.req.param("commentId"));
		await this.service.deleteComment(authData, lessonId, commentId);
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.COMMENT_DELETED,
		});
	};

	listCourseComments = async (c: Context) => {
		const authData = c.get("authData");
		const courseId = Number(c.req.param("courseId"));
		const data = await this.service.listCourseComments(authData, courseId, {
			page: Number(c.req.query("page") ?? 1) || 1,
			limit: Math.min(Number(c.req.query("limit") ?? 20) || 20, 100),
		});
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.COMMENTS_FETCHED,
			data,
		});
	};

	createCourseComment = async (c: Context) => {
		const authData = c.get("authData");
		const courseId = Number(c.req.param("courseId"));
		const input = await c.req.json();
		const data = await this.service.createCourseComment(
			authData,
			courseId,
			input,
		);
		return sendSuccessResponse(
			c,
			{ message: LessonCommunityMessages.COMMENT_ADDED, data },
			StatusCodes.CREATED,
		);
	};

	deleteCourseComment = async (c: Context) => {
		const authData = c.get("authData");
		const courseId = Number(c.req.param("courseId"));
		const commentId = Number(c.req.param("commentId"));
		await this.service.deleteCourseComment(authData, courseId, commentId);
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.COMMENT_DELETED,
		});
	};

	myReview = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.myReview(authData, lessonId);
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.REVIEW_SUMMARY_FETCHED,
			data,
		});
	};

	saveReview = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const input = await c.req.json();
		const data = await this.service.saveReview(authData, lessonId, input);
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.REVIEW_SAVED,
			data,
		});
	};

	reviewSummary = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.reviewSummary(authData, lessonId);
		return sendSuccessResponse(c, {
			message: LessonCommunityMessages.REVIEW_SUMMARY_FETCHED,
			data,
		});
	};
}
