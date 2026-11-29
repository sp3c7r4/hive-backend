import {
	index,
	integer,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import { timestamps } from "@/models/timestamps.b.model";

export const blogPostStatusEnum = pgEnum("blog_post_status", [
	"draft",
	"published",
]);

/* @info - `published_at` is the public sort key and the record of the first publish. It is
 * set once and never cleared, so unpublishing and republishing keeps the original date. */
export const blogPosts = pgTable(
	TableNames.BLOG_POSTS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		slug: varchar("slug", { length: 120 }).notNull(),
		title: varchar("title", { length: 200 }).notNull(),
		excerpt: varchar("excerpt", { length: 300 }).notNull(),
		content: text("content").notNull(),
		category: varchar("category", { length: 40 }).notNull().default("General"),
		coverImageUrl: varchar("cover_image_url", { length: 500 }),
		status: blogPostStatusEnum("status").notNull().default("draft"),
		publishedAt: timestamp("published_at", { withTimezone: true }),
		...timestamps,
	},
	(table) => [
		uniqueIndex("uq_blog_posts_slug").on(table.slug),
		index("idx_blog_posts_status_published").on(
			table.status,
			table.publishedAt,
		),
	],
);

/* @info - Reactions are anonymous: `visitor_key` is a random token the browser generates and
 * keeps, never a user id, so the blog needs no session. */
export const blogPostReactions = pgTable(
	TableNames.BLOG_POST_REACTIONS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		postId: integer("post_id")
			.notNull()
			.references(() => blogPosts.id, { onDelete: "cascade" }),
		emoji: varchar("emoji", { length: 8 }).notNull(),
		visitorKey: varchar("visitor_key", { length: 64 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("uq_blog_post_reactions").on(
			table.postId,
			table.emoji,
			table.visitorKey,
		),
		index("idx_blog_post_reactions_post").on(table.postId),
	],
);

export type BlogPost = typeof blogPosts.$inferSelect;
export type BlogPostReaction = typeof blogPostReactions.$inferSelect;
export type NewBlogPost = typeof blogPosts.$inferInsert;
export type BlogPostStatus = (typeof blogPostStatusEnum.enumValues)[number];
