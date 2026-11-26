import { relations } from "drizzle-orm";
import {
	type AnyPgColumn,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { softDelete } from "@/models/soft-delete.model";
import { timestamps } from "@/models/timestamps.b.model";
import { courses, lessons } from "@/modules/courses/course.model";
import { users } from "@/modules/user/user.model";

/**
 * @info - A lesson's own discussion. One reply level: `parentId` is null on a
 * top-level comment and on a reply, and the service refuses a parent that is
 * itself a reply. Soft deleted, because a removed comment still holds the replies
 * that answered it.
 */
export const lessonComments = pgTable(
	"lesson_comments",
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		/* @info - Every comment lives in a course. `lessonId` is set when it was
		 * written about one lesson, and null for a course-level message. */
		courseId: integer("course_id")
			.notNull()
			.references(() => courses.id, { onDelete: "cascade" }),
		lessonId: integer("lesson_id").references(() => lessons.id, {
			onDelete: "cascade",
		}),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		parentId: integer("parent_id").references(
			(): AnyPgColumn => lessonComments.id,
			{
				onDelete: "cascade",
			},
		),
		body: text("body").notNull(),
		/** A picture attached to the comment, served from S3. */
		imageUrl: text("image_url"),
		...timestamps,
		...softDelete,
	},
	(table) => [
		index("idx_lesson_comments_lesson").on(table.lessonId, table.createdAt),
		index("idx_lesson_comments_course").on(table.courseId, table.createdAt),
		index("idx_lesson_comments_parent").on(table.parentId),
	],
);

/**
 * @info - One rating per student per lesson, upserted: a student changing their
 * mind moves the average instead of adding a second vote. The instructor reads
 * an average and a count, never a name next to a score.
 */
export const lessonReviews = pgTable(
	"lesson_reviews",
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		lessonId: integer("lesson_id")
			.notNull()
			.references(() => lessons.id, { onDelete: "cascade" }),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		rating: integer("rating").notNull(),
		note: text("note"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("uq_lesson_reviews_user").on(table.userId, table.lessonId),
		index("idx_lesson_reviews_lesson").on(table.lessonId),
	],
);

export const lessonCommentsRelations = relations(lessonComments, ({ one }) => ({
	user: one(users, {
		fields: [lessonComments.userId],
		references: [users.id],
	}),
	lesson: one(lessons, {
		fields: [lessonComments.lessonId],
		references: [lessons.id],
	}),
}));

export const lessonReviewsRelations = relations(lessonReviews, ({ one }) => ({
	user: one(users, {
		fields: [lessonReviews.userId],
		references: [users.id],
	}),
	lesson: one(lessons, {
		fields: [lessonReviews.lessonId],
		references: [lessons.id],
	}),
}));

export type LessonComment = typeof lessonComments.$inferSelect;
export type NewLessonComment = typeof lessonComments.$inferInsert;
export type LessonReview = typeof lessonReviews.$inferSelect;
export type NewLessonReview = typeof lessonReviews.$inferInsert;
