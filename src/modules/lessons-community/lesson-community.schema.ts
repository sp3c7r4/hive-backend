import { z } from "zod";

/**
 * @info - A comment is a caption, a picture, or both. `body` is stored as an
 * empty string when only a picture is sent, because the column is NOT NULL and an
 * empty string is the honest value for "no caption".
 */
export const createLessonCommentSchema = z
	.object({
		body: z.string().trim().max(2000).optional(),
		/* @info - zod's .url() accepts `javascript:` and `data:`, and the panel puts
		 * this value in an href, so only http(s) is allowed through. */
		imageUrl: z
			.string()
			.trim()
			.max(500)
			.refine((value) => /^https?:\/\//i.test(value), {
				message: "imageUrl must start with http:// or https://",
			})
			.optional(),
		parentId: z.number().int().positive().optional(),
	})
	.refine((input) => Boolean(input.body?.trim()) || Boolean(input.imageUrl), {
		message: "Add a picture or write something first",
		path: ["body"],
	});

/** A course-level message: same shape, plus the lesson it answers when one is open. */
export const createCourseCommentSchema = createLessonCommentSchema.and(
	z.object({ lessonId: z.number().int().positive().optional() }),
);

export const lessonCommentListSchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const createLessonReviewSchema = z.object({
	rating: z.number().int().min(1).max(5),
	note: z.string().trim().max(500).optional(),
});

export type CreateLessonCommentInput = z.infer<
	typeof createLessonCommentSchema
>;
export type CreateLessonReviewInput = z.infer<typeof createLessonReviewSchema>;
