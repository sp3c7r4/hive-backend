import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { EmailJobNames, EmailTemplates } from "@/enums";
import { throwNotFoundError } from "@/helpers/errors/throw-errors";
import { sanitizeRichText } from "@/helpers/sanitize-html.helper";
import { signUnsubscribeToken } from "@/modules/email-preferences/unsubscribe-token";
import { notifications } from "@/modules/notifications/notification.model";
import { users } from "@/modules/user/user.model";
import { user_roles } from "@/modules/user/user-role.model";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import { BlogFieldError, BlogMessages } from "./blog.message";
import { type BlogPost, blogPostReactions, blogPosts } from "./blog.model";
import { revalidateBlog } from "./blog.revalidate";
import { BLOG_REACTION_EMOJIS } from "./blog.schema";

export type BlogNotifyRole = "instructor" | "student" | "parent";

/** @info - One insert per chunk keeps the publish request's single statement from becoming a
 * 5000-row monster if the platform grows. */
const NOTIFY_CHUNK = 500;

export interface BlogPostSummaryDto {
	id: number;
	slug: string;
	title: string;
	excerpt: string;
	category: string;
	coverImageUrl: string | null;
	status: "draft" | "published";
	publishedAt: string | null;
	updatedAt: string;
	readMinutes: number;
}

export interface BlogPostDto extends BlogPostSummaryDto {
	content: string;
}

/** @info - 200 words a minute, minimum one, computed once on the server so the admin list,
 * the index cards and the article page cannot disagree. */
const readMinutes = (content: string): number => {
	const words = content
		.replace(/<[^>]*>/g, " ")
		.split(/\s+/)
		.filter(Boolean).length;
	return Math.max(1, Math.round(words / 200));
};

const toDto = (row: BlogPost) => ({
	id: row.id,
	slug: row.slug,
	title: row.title,
	excerpt: row.excerpt,
	category: row.category,
	coverImageUrl: row.coverImageUrl ?? null,
	status: row.status,
	publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
	updatedAt: row.updatedAt.toISOString(),
	readMinutes: readMinutes(row.content),
});

const toSummary = (row: BlogPost): BlogPostSummaryDto => toDto(row);
const toDetail = (row: BlogPost): BlogPostDto => ({
	...toDto(row),
	content: row.content,
});

/** @info - The unique index is the only race-free guard on a slug: two admins saving at once
 * both pass a pre-check. Drizzle wraps the driver error, so the pg code sits on `cause`. */
const isUniqueViolation = (error: unknown): boolean => {
	let current: unknown = error;
	while (current && typeof current === "object") {
		if ((current as { code?: string }).code === "23505") return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
};

export class BlogService {
	private static instance: BlogService;

	static getInstance(): BlogService {
		if (!this.instance) this.instance = new BlogService();
		return this.instance;
	}

	private constructor() {}

	async create(data: {
		slug: string;
		title: string;
		excerpt: string;
		content: string;
		category?: string;
		coverImageUrl?: string | null;
	}): Promise<BlogPostDto> {
		try {
			const [row] = await getDb()
				.insert(blogPosts)
				.values({
					slug: data.slug,
					title: data.title,
					excerpt: data.excerpt,
					/* @info - The editor sends HTML and the backend does not assume the client
					 * cleaned it. Body images upload through /upload/feed-image, the same path a
					 * community post uses, so they are allowed here too. */
					content: sanitizeRichText(data.content),
					category: data.category ?? "General",
					coverImageUrl: data.coverImageUrl ?? null,
					status: "draft",
				})
				.returning();
			return toDetail(row!);
		} catch (error) {
			if (isUniqueViolation(error))
				throw new BlogFieldError("slug", BlogMessages.SLUG_TAKEN);
			throw error;
		}
	}

	async update(
		id: number,
		data: {
			slug?: string;
			title?: string;
			excerpt?: string;
			content?: string;
			category?: string;
			coverImageUrl?: string | null;
			status?: "draft" | "published";
			notifyRoles?: BlogNotifyRole[];
		},
	): Promise<BlogPostDto & { notified?: number }> {
		const db = getDb();
		const [existing] = await db
			.select()
			.from(blogPosts)
			.where(eq(blogPosts.id, id))
			.limit(1);
		if (!existing) throwNotFoundError(BlogMessages.NOT_FOUND);

		/* @info - A published post's URL is indexed and linked. Unpublishing does not reopen
		 * the slug: only a post that has never been published may change it. Re-sending the
		 * same slug is a no-op, not an error. */
		if (
			data.slug !== undefined &&
			data.slug !== existing!.slug &&
			existing!.publishedAt !== null
		)
			throw new BlogFieldError("slug", BlogMessages.SLUG_LOCKED);

		const updates: Partial<BlogPost> = {};
		if (data.slug !== undefined) updates.slug = data.slug;
		if (data.title !== undefined) updates.title = data.title;
		if (data.excerpt !== undefined) updates.excerpt = data.excerpt;
		if (data.content !== undefined)
			updates.content = sanitizeRichText(data.content);
		if (data.category !== undefined) updates.category = data.category;
		if (data.coverImageUrl !== undefined)
			updates.coverImageUrl = data.coverImageUrl;
		if (data.status !== undefined) {
			updates.status = data.status;
			/* @info - Set once: the first publish is the date readers see. Republishing after
			 * an unpublish keeps it, so the order of the index does not move. */
			if (data.status === "published" && existing!.publishedAt === null)
				updates.publishedAt = new Date();
		}

		if (Object.keys(updates).length === 0) return toDetail(existing!);

		try {
			/* @info - The first publish is claimed in the UPDATE itself (published_at must still
			 * be null), not decided from the read above. Two requests for the same publish, a
			 * double click or a retry, both read null; only one UPDATE can match, so only one
			 * announces. The loser keeps the post as the winner saved it. */
			const claimsFirstPublish =
				updates.status === "published" && existing!.publishedAt === null;
			let [row] = await db
				.update(blogPosts)
				.set(updates)
				.where(
					claimsFirstPublish
						? and(eq(blogPosts.id, id), isNull(blogPosts.publishedAt))
						: eq(blogPosts.id, id),
				)
				.returning();
			const firstPublish = claimsFirstPublish && !!row;
			if (!row && claimsFirstPublish)
				[row] = await db
					.select()
					.from(blogPosts)
					.where(eq(blogPosts.id, id))
					.limit(1);

			/* @info - Only the first publish, and only when the admin named an audience. An
			 * edit to a live article must not spam everyone again. */
			const notified =
				firstPublish && data.notifyRoles?.length && row
					? await this.announce(row, data.notifyRoles)
					: 0;

			await revalidateBlog(row!.slug);
			return {
				...toDetail(row!),
				...(notified > 0 ? { notified } : {}),
			};
		} catch (error) {
			if (isUniqueViolation(error))
				throw new BlogFieldError("slug", BlogMessages.SLUG_TAKEN);
			throw error;
		}
	}

	/**
	 * @info - In-app notification rows first (one bulk insert), then one queued email per
	 * recipient. The queue does the sending, so publishing never waits on SMTP.
	 */
	private announce = async (
		post: BlogPost,
		roles: BlogNotifyRole[],
	): Promise<number> => {
		const db = getDb();
		const recipients = await db
			.select({
				id: users.id,
				email: users.email,
				firstName: users.firstName,
				emailsOff: users.marketingEmailsOffAt,
				role: user_roles.role,
			})
			.from(users)
			.innerJoin(user_roles, eq(user_roles.userId, users.id))
			.where(inArray(user_roles.role, roles));

		if (recipients.length === 0) return 0;

		const title = "New on the Hive blog";
		const message = `${post.title}: ${post.excerpt}`.slice(0, 1000);
		for (let i = 0; i < recipients.length; i += NOTIFY_CHUNK) {
			await db.insert(notifications).values(
				recipients.slice(i, i + NOTIFY_CHUNK).map((r) => ({
					userId: r.id,
					role: r.role as any,
					type: "blog" as any,
					title,
					message,
					metadata: { slug: post.slug } as any,
				})),
			);
		}

		const queue = EmailQueueService.getInstance();
		const postUrl = `${config.siteUrl}/blog/${post.slug}`;
		for (const recipient of recipients) {
			/* @info - audience verdict forward: an announcement carries no child data, but a
			 * managed child has no address, so there is nowhere to forward it to. */
			if (!recipient.email || recipient.emailsOff) continue;
			const token = signUnsubscribeToken(recipient.id);
			await queue.add(EmailJobNames.BLOG_PUBLISHED, {
				message: {
					to: recipient.email,
					subject: post.title,
					/* @info - RFC 8058: Gmail and Yahoo show their own Unsubscribe button from these. */
					headers: {
						"List-Unsubscribe": `<${config.getEnvUrl()}/api/v1/email/unsubscribe/${token}>`,
						"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
					},
				},
				template: EmailTemplates.BLOG_PUBLISHED as any,
				locals: {
					firstName: recipient.firstName,
					title: post.title,
					excerpt: post.excerpt,
					category: post.category,
					readMinutes: readMinutes(post.content),
					coverImageUrl: post.coverImageUrl,
					postUrl,
					unsubscribeUrl: `${config.siteUrl}/unsubscribe?t=${token}`,
				},
				identifier: `blog-${post.id}`,
				idempotencyKey: `blog-${post.id}-${recipient.id}`,
			});
		}

		return recipients.length;
	};

	async remove(id: number): Promise<void> {
		const [row] = await getDb()
			.delete(blogPosts)
			.where(eq(blogPosts.id, id))
			.returning({ id: blogPosts.id, slug: blogPosts.slug });
		if (!row) throwNotFoundError(BlogMessages.NOT_FOUND);
		await revalidateBlog(row!.slug);
	}

	async adminGet(id: number): Promise<BlogPostDto> {
		const [row] = await getDb()
			.select()
			.from(blogPosts)
			.where(eq(blogPosts.id, id))
			.limit(1);
		if (!row) throwNotFoundError(BlogMessages.NOT_FOUND);
		return toDetail(row!);
	}

	async adminList(params: {
		page?: number;
		limit?: number;
		status?: "draft" | "published";
		search?: string;
	}): Promise<{
		items: BlogPostSummaryDto[];
		page: number;
		limit: number;
		total: number;
		totalPages: number;
	}> {
		const db = getDb();
		const page = params.page ?? 1;
		const limit = Math.min(params.limit ?? 20, 50);
		const where = and(
			params.status ? eq(blogPosts.status, params.status) : undefined,
			params.search
				? or(
						ilike(blogPosts.title, `%${params.search}%`),
						ilike(blogPosts.slug, `%${params.search}%`),
					)
				: undefined,
		);

		const [rows, countRow] = await Promise.all([
			db
				.select()
				.from(blogPosts)
				.where(where)
				.orderBy(desc(blogPosts.createdAt))
				.limit(limit)
				.offset((page - 1) * limit),
			db
				.select({ total: sql<number>`count(*)::int` })
				.from(blogPosts)
				.where(where),
		]);

		const total = countRow[0]?.total ?? 0;
		return {
			items: rows.map(toSummary),
			page,
			limit,
			total,
			totalPages: Math.max(1, Math.ceil(total / limit)),
		};
	}

	async publicList(params: { page?: number; limit?: number }): Promise<{
		items: BlogPostSummaryDto[];
		page: number;
		limit: number;
		total: number;
		totalPages: number;
	}> {
		const db = getDb();
		const page = params.page ?? 1;
		const limit = Math.min(params.limit ?? 10, 50);
		const where = eq(blogPosts.status, "published");

		const [rows, countRow] = await Promise.all([
			db
				.select()
				.from(blogPosts)
				.where(where)
				.orderBy(desc(blogPosts.publishedAt))
				.limit(limit)
				.offset((page - 1) * limit),
			db
				.select({ total: sql<number>`count(*)::int` })
				.from(blogPosts)
				.where(where),
		]);

		const total = countRow[0]?.total ?? 0;
		return {
			items: rows.map(toSummary),
			page,
			limit,
			total,
			totalPages: Math.max(1, Math.ceil(total / limit)),
		};
	}

	/** @info - Id of a published post, or the same 404 a reader gets. Reactions are public, so
	 * the rule is the same one the article page follows. */
	private publishedIdBySlug = async (slug: string): Promise<number> => {
		const [row] = await getDb()
			.select({ id: blogPosts.id })
			.from(blogPosts)
			.where(and(eq(blogPosts.slug, slug), eq(blogPosts.status, "published")))
			.limit(1);
		if (!row) throwNotFoundError(BlogMessages.NOT_FOUND);
		return row!.id;
	};

	async reactionCounts(slug: string): Promise<Record<string, number>> {
		const postId = await this.publishedIdBySlug(slug);
		const rows = await getDb()
			.select({
				emoji: blogPostReactions.emoji,
				total: sql<number>`count(*)::int`,
			})
			.from(blogPostReactions)
			.where(eq(blogPostReactions.postId, postId))
			.groupBy(blogPostReactions.emoji);

		const counts: Record<string, number> = {};
		for (const emoji of BLOG_REACTION_EMOJIS) counts[emoji] = 0;
		for (const row of rows) counts[row.emoji] = row.total;
		return counts;
	}

	/** @info - Toggle: pressing your own reaction again removes it. One row per visitor per
	 * emoji, enforced by the unique index rather than by a read-then-write. */
	async toggleReaction(
		slug: string,
		emoji: string,
		visitorKey: string,
	): Promise<Record<string, number>> {
		const postId = await this.publishedIdBySlug(slug);
		const db = getDb();
		const where = and(
			eq(blogPostReactions.postId, postId),
			eq(blogPostReactions.emoji, emoji),
			eq(blogPostReactions.visitorKey, visitorKey),
		);

		const removed = await db
			.delete(blogPostReactions)
			.where(where)
			.returning({ id: blogPostReactions.id });

		if (removed.length === 0) {
			await db
				.insert(blogPostReactions)
				.values({ postId, emoji, visitorKey })
				.onConflictDoNothing();
		}

		return this.reactionCounts(slug);
	}

	async publicGetBySlug(slug: string): Promise<BlogPostDto> {
		const [row] = await getDb()
			.select()
			.from(blogPosts)
			.where(and(eq(blogPosts.slug, slug), eq(blogPosts.status, "published")))
			.limit(1);
		/* @info - One message for a draft and for a typo: the public endpoint must not reveal
		 * which drafts exist. */
		if (!row) throwNotFoundError(BlogMessages.NOT_FOUND);
		return toDetail(row!);
	}
}
