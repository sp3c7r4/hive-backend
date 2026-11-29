import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import {
	throwBadRequestError,
	throwForbiddenError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { courses, lessons, modules } from "@/modules/courses/course.model";
import { enrollments } from "@/modules/enrollments/enrollment.model";
import { users } from "@/modules/user/user.model";
import { serviceLogger } from "@/utils";
import { LessonCommunityMessages } from "./lesson-community.message";
import { lessonComments, lessonReviews } from "./lesson-community.model";
import type {
	CreateLessonCommentInput,
	CreateLessonReviewInput,
} from "./lesson-community.schema";

/**
 * @info - Comments and reviews live next to a lesson, and the rule that decides
 * who may take part is enrolment. `isLessonVisibleTo` deliberately answers only
 * "is this lesson visible" (its own comment says enrolment is a separate
 * question), so it is not enough on its own: a signed-in stranger could post on a
 * paid course lesson. Everything here goes through `lessonAccess` instead.
 *
 * Deleting a comment is scoped to the lesson in the URL: the comment is looked up
 * by `(id, lessonId)`, so an instructor who owns another course cannot reach it
 * by guessing an id.
 */
type LessonRow = {
	id: number;
	title: string;
	moduleId: number;
	courseId: number;
	instructorId: number;
	allowComments: boolean | null;
};

export class LessonCommunityService {
	private static instance: LessonCommunityService;
	private readonly log = serviceLogger("LessonCommunityService");

	static getInstance(): LessonCommunityService {
		if (!LessonCommunityService.instance) {
			LessonCommunityService.instance = new LessonCommunityService();
		}
		return LessonCommunityService.instance;
	}

	private isAdmin = (authData?: IAuthData): boolean =>
		Array.isArray(authData?.roles) && authData.roles.includes("admin");

	/** Lesson, its module and its course, in one read. 404 when the lesson is gone. */
	private loadLesson = async (lessonId: number): Promise<LessonRow> => {
		const rows = await getDb()
			.select({
				id: lessons.id,
				title: lessons.title,
				moduleId: modules.id,
				courseId: courses.id,
				instructorId: courses.instructorId,
				allowComments: courses.allowComments,
			})
			.from(lessons)
			.innerJoin(modules, eq(modules.id, lessons.moduleId))
			.innerJoin(courses, eq(courses.id, modules.courseId))
			.where(and(eq(lessons.id, lessonId), isNull(courses.deletedAt)))
			.limit(1);
		return rows[0] ?? throwNotFoundError("Lesson not found");
	};

	/**
	 * @info - The owning instructor and a platform admin pass; everyone else must
	 * hold an enrollment in the lesson's course.
	 */
	private lessonAccess = async (
		authData: IAuthData | undefined,
		lessonId: number,
	): Promise<LessonRow> => {
		const lesson = await this.loadLesson(lessonId);
		if (
			Number(lesson.instructorId) === Number(authData?.id) ||
			this.isAdmin(authData)
		) {
			return lesson;
		}
		const enrolledRows = await getDb()
			.select({ id: enrollments.id })
			.from(enrollments)
			.where(
				and(
					eq(enrollments.userId, Number(authData?.id)),
					eq(enrollments.courseId, Number(lesson.courseId)),
				),
			)
			.limit(1);
		if (!enrolledRows[0])
			throwForbiddenError(LessonCommunityMessages.NOT_ENROLLED);
		return lesson;
	};

	/**
	 * @info - The course-level rule, for the rail's single thread: the owning
	 * instructor and admins pass, everyone else must hold an enrollment.
	 */
	private courseAccess = async (
		authData: IAuthData | undefined,
		courseId: number,
	) => {
		const rows = await getDb()
			.select({
				id: courses.id,
				instructorId: courses.instructorId,
				allowComments: courses.allowComments,
			})
			.from(courses)
			.where(and(eq(courses.id, courseId), isNull(courses.deletedAt)))
			.limit(1);
		const course = rows[0] ?? throwNotFoundError("Course not found");
		if (
			Number(course.instructorId) === Number(authData?.id) ||
			this.isAdmin(authData)
		) {
			return course;
		}
		const enrolled = await getDb()
			.select({ id: enrollments.id })
			.from(enrollments)
			.where(
				and(
					eq(enrollments.userId, Number(authData?.id)),
					eq(enrollments.courseId, courseId),
				),
			)
			.limit(1);
		if (!enrolled[0]) throwForbiddenError(LessonCommunityMessages.NOT_ENROLLED);
		return course;
	};

	private authorOf = async (userId: number) => {
		const [row] = await getDb()
			.select({
				id: users.id,
				firstName: users.firstName,
				lastName: users.lastName,
				avatarUrl: users.avatarUrl,
			})
			.from(users)
			.where(eq(users.id, userId))
			.limit(1);
		return row ?? null;
	};

	/* ── Comments ────────────────────────────────────────────── */

	listComments = async (
		authData: IAuthData,
		lessonId: number,
		params: { page: number; limit: number },
	) => {
		await this.lessonAccess(authData, lessonId);
		const db = getDb();

		const tops = await db
			.select()
			.from(lessonComments)
			.where(
				and(
					eq(lessonComments.lessonId, lessonId),
					isNull(lessonComments.parentId),
				),
			)
			.orderBy(desc(lessonComments.createdAt))
			.limit(params.limit)
			.offset((params.page - 1) * params.limit);

		if (tops.length === 0) return [];

		const replies = await db
			.select()
			.from(lessonComments)
			.where(
				and(
					eq(lessonComments.lessonId, lessonId),
					sql`${lessonComments.parentId} = ANY(${sql.raw(`ARRAY[${tops.map((t) => Number(t.id)).join(",")}]::int[]`)})`,
				),
			)
			.orderBy(asc(lessonComments.createdAt));

		const authors = new Map<
			number,
			Awaited<ReturnType<typeof this.authorOf>>
		>();
		for (const row of [...tops, ...replies]) {
			if (!authors.has(Number(row.userId))) {
				authors.set(
					Number(row.userId),
					await this.authorOf(Number(row.userId)),
				);
			}
		}

		const shape = (row: (typeof tops)[number]) => ({
			id: Number(row.id),
			body: row.deletedAt ? null : row.body,
			imageUrl: row.deletedAt ? null : (row.imageUrl ?? null),
			createdAt: row.createdAt,
			deletedAt: row.deletedAt ?? null,
			user: authors.get(Number(row.userId)) ?? null,
			replies: [] as any[],
		});

		const byParent = new Map<number, any[]>();
		for (const reply of replies) {
			const key = Number(reply.parentId);
			byParent.set(key, [...(byParent.get(key) ?? []), shape(reply)]);
		}

		return tops.map((top) => ({
			...shape(top),
			replies: byParent.get(Number(top.id)) ?? [],
		}));
	};

	createComment = async (
		authData: IAuthData,
		lessonId: number,
		input: CreateLessonCommentInput,
	) => {
		const lesson = await this.lessonAccess(authData, lessonId);
		if (!lesson.allowComments) {
			throwBadRequestError(LessonCommunityMessages.COMMENTS_OFF);
		}

		if (input.parentId != null) {
			const parentRows = await getDb()
				.select({
					id: lessonComments.id,
					lessonId: lessonComments.lessonId,
					parentId: lessonComments.parentId,
				})
				.from(lessonComments)
				.where(eq(lessonComments.id, input.parentId))
				.limit(1);
			const parent =
				parentRows[0] ??
				throwBadRequestError(LessonCommunityMessages.PARENT_MISMATCH);
			if (Number(parent.lessonId) !== Number(lessonId)) {
				throwBadRequestError(LessonCommunityMessages.PARENT_MISMATCH);
			}
			if (parent.parentId != null) {
				throwBadRequestError(LessonCommunityMessages.PARENT_IS_REPLY);
			}
		}

		const created =
			(
				await getDb()
					.insert(lessonComments)
					.values({
						courseId: Number(lesson.courseId),
						lessonId,
						userId: Number(authData.id),
						parentId: input.parentId ?? null,
						body: input.body?.trim() ?? "",
						imageUrl: input.imageUrl ?? null,
					})
					.returning()
			)[0] ?? throwBadRequestError(LessonCommunityMessages.COMMENT_SAVE_FAILED);

		this.log.info(`Comment ${created?.id} added to lesson ${lessonId}`);
		return {
			id: Number(created.id),
			body: created.body,
			imageUrl: created.imageUrl ?? null,
			createdAt: created.createdAt,
			deletedAt: null,
			user: await this.authorOf(Number(authData.id)),
			replies: [],
		};
	};

	deleteComment = async (
		authData: IAuthData,
		lessonId: number,
		commentId: number,
	) => {
		const lesson = await this.lessonAccess(authData, lessonId);

		/* @info - Looked up by (id, lesson) together: a comment on another lesson is
		 * a 404 here, not a 403 that confirms it exists. */
		const commentRows = await getDb()
			.select({ id: lessonComments.id, userId: lessonComments.userId })
			.from(lessonComments)
			.where(
				and(
					eq(lessonComments.id, commentId),
					eq(lessonComments.lessonId, lessonId),
				),
			)
			.limit(1);
		const comment =
			commentRows[0] ??
			throwNotFoundError(LessonCommunityMessages.COMMENT_NOT_FOUND);

		const isAuthor = Number(comment.userId) === Number(authData.id);
		const isOwner =
			Number(lesson.instructorId) === Number(authData.id) ||
			this.isAdmin(authData);
		if (!isAuthor && !isOwner) {
			throwForbiddenError(LessonCommunityMessages.DELETE_FORBIDDEN);
		}

		await getDb()
			.update(lessonComments)
			.set({ deletedAt: new Date() })
			.where(eq(lessonComments.id, commentId));

		this.log.info(`Comment ${commentId} soft-deleted`);
	};

	/* ── Course thread ───────────────────────────────────────── */

	/**
	 * @info - One thread for the whole course: every lesson's comments plus the
	 * course-level ones, oldest first, each carrying the lesson it was written
	 * about (null when there is none). Replies stay nested.
	 */
	listCourseComments = async (
		authData: IAuthData,
		courseId: number,
		params: { page: number; limit: number },
	) => {
		await this.courseAccess(authData, courseId);
		const db = getDb();

		const tops = await db
			.select({
				id: lessonComments.id,
				body: lessonComments.body,
				imageUrl: lessonComments.imageUrl,
				createdAt: lessonComments.createdAt,
				deletedAt: lessonComments.deletedAt,
				userId: lessonComments.userId,
				lessonId: lessonComments.lessonId,
				lessonTitle: lessons.title,
			})
			.from(lessonComments)
			.leftJoin(lessons, eq(lessons.id, lessonComments.lessonId))
			.where(
				and(
					eq(lessonComments.courseId, courseId),
					isNull(lessonComments.parentId),
				),
			)
			.orderBy(desc(lessonComments.createdAt))
			.limit(params.limit)
			.offset((params.page - 1) * params.limit);

		if (tops.length === 0) return [];

		const topIds = tops.map((t) => Number(t.id));
		const replies = await db
			.select({
				id: lessonComments.id,
				body: lessonComments.body,
				imageUrl: lessonComments.imageUrl,
				createdAt: lessonComments.createdAt,
				deletedAt: lessonComments.deletedAt,
				userId: lessonComments.userId,
				parentId: lessonComments.parentId,
				lessonId: lessonComments.lessonId,
				lessonTitle: lessons.title,
			})
			.from(lessonComments)
			.leftJoin(lessons, eq(lessons.id, lessonComments.lessonId))
			.where(
				and(
					eq(lessonComments.courseId, courseId),
					sql`${lessonComments.parentId} = ANY(${sql.raw(`ARRAY[${topIds.join(",")}]::int[]`)})`,
				),
			)
			.orderBy(asc(lessonComments.createdAt));

		const authors = new Map<
			number,
			Awaited<ReturnType<typeof this.authorOf>>
		>();
		for (const row of [...tops, ...replies]) {
			const userId = Number(row.userId);
			if (!authors.has(userId))
				authors.set(userId, await this.authorOf(userId));
		}

		const shape = (
			row: (typeof tops)[number] & { parentId?: number | null },
		) => ({
			id: Number(row.id),
			body: row.deletedAt ? null : row.body,
			imageUrl: row.deletedAt ? null : (row.imageUrl ?? null),
			createdAt: row.createdAt,
			deletedAt: row.deletedAt ?? null,
			user: authors.get(Number(row.userId)) ?? null,
			lesson: row.lessonId
				? { id: Number(row.lessonId), title: row.lessonTitle ?? "" }
				: null,
			replies: [] as any[],
		});

		const byParent = new Map<number, any[]>();
		for (const reply of replies) {
			const key = Number(reply.parentId);
			byParent.set(key, [...(byParent.get(key) ?? []), shape(reply)]);
		}

		return tops.map((top) => ({
			...shape(top),
			replies: byParent.get(Number(top.id)) ?? [],
		}));
	};

	/** A course-level message, or one pinned to a lesson the caller names. */
	createCourseComment = async (
		authData: IAuthData,
		courseId: number,
		input: CreateLessonCommentInput & { lessonId?: number },
	) => {
		const course = await this.courseAccess(authData, courseId);
		if (!course.allowComments) {
			throwBadRequestError(LessonCommunityMessages.COMMENTS_OFF);
		}

		if (input.lessonId != null) {
			const rows = await getDb()
				.select({ id: lessons.id })
				.from(lessons)
				.innerJoin(modules, eq(modules.id, lessons.moduleId))
				.where(
					and(eq(lessons.id, input.lessonId), eq(modules.courseId, courseId)),
				)
				.limit(1);
			if (!rows[0])
				throwBadRequestError(LessonCommunityMessages.PARENT_MISMATCH);
		}

		/* @info - A reply has to point at a top-level message on this same course,
		 * and it inherits that message's lesson when the composer does not send one. */
		let lessonId = input.lessonId ?? null;
		if (input.parentId != null) {
			const parents = await getDb()
				.select({
					id: lessonComments.id,
					lessonId: lessonComments.lessonId,
					parentId: lessonComments.parentId,
					courseId: lessonComments.courseId,
				})
				.from(lessonComments)
				.where(eq(lessonComments.id, input.parentId))
				.limit(1);
			const parent =
				parents[0] ??
				throwBadRequestError(LessonCommunityMessages.PARENT_MISMATCH_COURSE);
			if (Number(parent.courseId) !== Number(courseId))
				throwBadRequestError(LessonCommunityMessages.PARENT_MISMATCH_COURSE);
			if (parent.parentId != null)
				throwBadRequestError(LessonCommunityMessages.PARENT_IS_REPLY);
			lessonId = parent.lessonId != null ? Number(parent.lessonId) : lessonId;
		}

		const created =
			(
				await getDb()
					.insert(lessonComments)
					.values({
						courseId,
						lessonId,
						userId: Number(authData.id),
						parentId: input.parentId ?? null,
						body: input.body?.trim() ?? "",
						imageUrl: input.imageUrl ?? null,
					})
					.returning()
			)[0] ?? throwBadRequestError(LessonCommunityMessages.COMMENT_SAVE_FAILED);

		return {
			id: Number(created.id),
			body: created.body,
			imageUrl: created.imageUrl ?? null,
			createdAt: created.createdAt,
			deletedAt: null,
			user: await this.authorOf(Number(authData.id)),
			lesson: lessonId ? await this.lessonTitleOf(lessonId) : null,
			replies: [],
		};
	};

	/** The `{id, title}` label the thread shows under an author's name. */
	private lessonTitleOf = async (lessonId: number) => {
		const rows = await getDb()
			.select({ id: lessons.id, title: lessons.title })
			.from(lessons)
			.where(eq(lessons.id, lessonId))
			.limit(1);
		const row = rows[0];
		return row ? { id: Number(row.id), title: row.title ?? "" } : null;
	};

	/** Delete scoped to the course: author or the course's owning instructor. */
	deleteCourseComment = async (
		authData: IAuthData,
		courseId: number,
		commentId: number,
	) => {
		const course = await this.courseAccess(authData, courseId);
		const comment =
			(
				await getDb()
					.select({ id: lessonComments.id, userId: lessonComments.userId })
					.from(lessonComments)
					.where(
						and(
							eq(lessonComments.id, commentId),
							eq(lessonComments.courseId, courseId),
						),
					)
					.limit(1)
			)[0] ?? throwNotFoundError(LessonCommunityMessages.COMMENT_NOT_FOUND);

		const isAuthor = Number(comment.userId) === Number(authData.id);
		const isOwner =
			Number(course.instructorId) === Number(authData.id) ||
			this.isAdmin(authData);
		if (!isAuthor && !isOwner) {
			throwForbiddenError(LessonCommunityMessages.DELETE_FORBIDDEN);
		}

		await getDb()
			.update(lessonComments)
			.set({ deletedAt: new Date() })
			.where(eq(lessonComments.id, commentId));
	};

	/* ── Reviews ─────────────────────────────────────────────── */

	myReview = async (authData: IAuthData, lessonId: number) => {
		await this.lessonAccess(authData, lessonId);
		const [row] = await getDb()
			.select({ rating: lessonReviews.rating, note: lessonReviews.note })
			.from(lessonReviews)
			.where(
				and(
					eq(lessonReviews.lessonId, lessonId),
					eq(lessonReviews.userId, Number(authData.id)),
				),
			)
			.limit(1);
		return row ? { rating: Number(row.rating), note: row.note ?? null } : null;
	};

	saveReview = async (
		authData: IAuthData,
		lessonId: number,
		input: CreateLessonReviewInput,
	) => {
		await this.lessonAccess(authData, lessonId);
		const userId = Number(authData.id);
		const note = input.note?.trim() ? input.note.trim() : null;

		const rows = await getDb()
			.insert(lessonReviews)
			.values({ lessonId, userId, rating: input.rating, note })
			.onConflictDoUpdate({
				target: [lessonReviews.userId, lessonReviews.lessonId],
				set: { rating: input.rating, note, updatedAt: new Date() },
			})
			.returning({ rating: lessonReviews.rating });

		return { rating: Number(rows[0]?.rating ?? input.rating) };
	};

	reviewSummary = async (authData: IAuthData, lessonId: number) => {
		const lesson = await this.loadLesson(lessonId);
		const isOwner =
			Number(lesson.instructorId) === Number(authData.id) ||
			this.isAdmin(authData);
		if (!isOwner) {
			throwForbiddenError(LessonCommunityMessages.SUMMARY_FORBIDDEN);
		}

		const [aggregate] = await getDb()
			.select({
				count: sql<number>`count(*)::int`,
				average: sql<number>`coalesce(avg(${lessonReviews.rating}), 0)`,
			})
			.from(lessonReviews)
			.where(eq(lessonReviews.lessonId, lessonId));

		const count = Number(aggregate?.count ?? 0);
		const average = Math.round(Number(aggregate?.average ?? 0) * 10) / 10;

		/* @info - Notes appear only from three reviews up: with one or two, the note
		 * identifies its author in a class the instructor knows by name. */
		const notes =
			count >= 3
				? (
						await getDb()
							.select({
								rating: lessonReviews.rating,
								note: lessonReviews.note,
								createdAt: lessonReviews.createdAt,
							})
							.from(lessonReviews)
							.where(eq(lessonReviews.lessonId, lessonId))
							.orderBy(desc(lessonReviews.createdAt))
					).map((row) => ({
						rating: Number(row.rating),
						note: row.note,
						createdAt: row.createdAt,
					}))
				: [];

		return { average, count, notes };
	};
}
