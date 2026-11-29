import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { CommunityFeedService } from "@/modules/communities/community-feed.service";
import { CommunityService } from "@/modules/communities/community.service";
import {
	communityPostComments,
	communityPosts,
} from "@/modules/communities/community-feed.model";
import { communities } from "@/modules/communities/community.model";
import { lessons } from "@/modules/courses/course.model";
import { CourseService } from "@/modules/courses/course.service";

/**
 * @info - Four fields are stored as HTML and rendered as HTML: community post content,
 * comment content, community description and lesson description. Their controllers read the
 * raw request body (not `c.req.valid`), so the Zod schemas never see the value: the service is
 * the only place that can clean it. These tests write through the services and read the column
 * back, which is the thing a student's browser will eventually render.
 *
 * Plain text has to survive untouched. The frontend escapes plain text at render, so a body
 * stored as "Tom &amp; Jerry" renders the entity, and every later edit escapes it again.
 */
describe("rich text as it is stored", () => {
	const feed = CommunityFeedService.getInstance();
	const communityService = CommunityService.getInstance();
	const courseService = CourseService.getInstance();
	let db: ReturnType<typeof getDb>;

	const stamp = Date.now();
	const EMAIL = `richtext-${stamp}@test.local`;
	const SLUG = `richtext-${stamp}`;
	let userId: number;
	let communityId: number;
	let lessonId: number;
	let auth: IAuthData;

	const postContent = async (postId: number) => {
		const [row] = await db
			.select({ content: communityPosts.content })
			.from(communityPosts)
			.where(eq(communityPosts.id, postId))
			.limit(1);
		return row?.content;
	};

	const commentContent = async (commentId: number) => {
		const [row] = await db
			.select({ content: communityPostComments.content })
			.from(communityPostComments)
			.where(eq(communityPostComments.id, commentId))
			.limit(1);
		return row?.content;
	};

	const communityDescription = async () => {
		const [row] = await db
			.select({ description: communities.description })
			.from(communities)
			.where(eq(communities.id, communityId))
			.limit(1);
		return row?.description;
	};

	const lessonDescription = async () => {
		const [row] = await db
			.select({ description: lessons.description })
			.from(lessons)
			.where(eq(lessons.id, lessonId))
			.limit(1);
		return row?.description;
	};

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		db = getDb();

		const user = await db.execute(
			`INSERT INTO users (first_name, last_name, email, onboarded)
			 VALUES ('Rich', 'Text', '${EMAIL}', true) RETURNING id`,
		);
		userId = Number((user.rows[0] as { id: number }).id);
		auth = {
			id: userId,
			roles: ["instructor"],
			email: EMAIL,
		} as unknown as IAuthData;

		const community = await db.execute(
			`INSERT INTO communities (owner_id, name, slug)
			 VALUES (${userId}, 'Rich Text', '${SLUG}') RETURNING id`,
		);
		communityId = Number((community.rows[0] as { id: number }).id);

		const anyCommunity = await db.execute(
			`SELECT id FROM communities ORDER BY id LIMIT 1`,
		);
		const courseCommunityId = Number(
			(anyCommunity.rows[0] as { id: number } | undefined)?.id ?? communityId,
		);

		const course = await db.execute(
			`INSERT INTO courses (instructor_id, community_id, title, slug, status, category, price)
			 VALUES (${userId}, ${courseCommunityId}, 'Rich Text', '${SLUG}', 'draft', 'test', 0)
			 RETURNING id`,
		);
		const courseId = Number((course.rows[0] as { id: number }).id);

		const mod = await db.execute(
			`INSERT INTO modules (course_id, title) VALUES (${courseId}, 'Module') RETURNING id`,
		);
		const moduleId = Number((mod.rows[0] as { id: number }).id);

		const lesson = await db.execute(
			`INSERT INTO lessons (module_id, title, type)
			 VALUES (${moduleId}, 'Lesson', 'text') RETURNING id`,
		);
		lessonId = Number((lesson.rows[0] as { id: number }).id);
	});

	afterAll(async () => {
		if (communityId) {
			await db.execute(
				`DELETE FROM community_posts WHERE community_id = ${communityId}`,
			);
		}
		await db.execute(`DELETE FROM courses WHERE slug = '${SLUG}'`);
		await db.execute(`DELETE FROM communities WHERE slug = '${SLUG}'`);
		await db.execute(`DELETE FROM users WHERE email = '${EMAIL}'`);
	});

	describe("community posts", () => {
		it("stores plain text byte for byte, on create and on edit", async () => {
			for (const text of [
				"Tom & Jerry",
				"if a < b",
				"line one\nline two",
				"5 > 3 and 2 < 4",
			]) {
				const post = await feed.createPost(auth, SLUG, { content: text });
				expect(await postContent(post.id)).toBe(text);

				const edited = `${text} (edited)`;
				await feed.updatePost(auth, post.id, { content: edited });
				expect(await postContent(post.id)).toBe(edited);
			}
		});

		it("cleans HTML before it is stored, on create and on edit", async () => {
			const hostile =
				'<p onclick="alert(1)">ok</p><!-- " --><img src=x onerror=alert(1)>';
			const post = await feed.createPost(auth, SLUG, { content: hostile });
			const stored = await postContent(post.id);
			expect(stored).not.toMatch(/onclick|onerror/i);
			expect(stored).toContain("<p>ok</p>");

			await feed.updatePost(auth, post.id, {
				content: '<a href="javascript:alert(1)">x</a>',
			});
			expect(await postContent(post.id)).not.toMatch(/javascript:/i);
		});

		it("keeps only the classes the editor sets", async () => {
			const post = await feed.createPost(auth, SLUG, {
				content:
					'<p class="fixed inset-0 z-[9999]">x</p><a href="/x" class="text-primary fixed">l</a>' +
					'<pre class="rounded-lg text-sm"><code class="language-js"><span class="hljs-keyword fixed">c</span></code></pre>',
			});
			const stored = (await postContent(post.id)) ?? "";
			expect(stored).not.toMatch(/fixed|inset-0|z-\[9999\]/);
			expect(stored).toContain("text-primary");
			expect(stored).toContain("language-js");
			expect(stored).toContain("hljs-keyword");
		});

		it("refuses a post that is empty once cleaned", async () => {
			await expect(
				feed.createPost(auth, SLUG, {
					content: "<script>alert(1)</script>",
				}),
			).rejects.toThrow(/post/i);
		});

		it("accepts an image-only post", async () => {
			const post = await feed.createPost(auth, SLUG, {
				content: '<img src="/x.png" alt="cover">',
			});
			expect(await postContent(post.id)).toContain("<img");
		});
	});

	describe("community comments", () => {
		it("stores plain text byte for byte, on create and on edit", async () => {
			const post = await feed.createPost(auth, SLUG, { content: "post" });
			const comment = await feed.createComment(auth, post.id, {
				content: "Tom & Jerry",
			});
			expect(await commentContent(comment.id)).toBe("Tom & Jerry");

			await feed.updateComment(auth, comment.id, { content: "if a < b" });
			expect(await commentContent(comment.id)).toBe("if a < b");
		});

		it("cleans HTML and refuses an empty comment", async () => {
			const post = await feed.createPost(auth, SLUG, { content: "post" });
			const comment = await feed.createComment(auth, post.id, {
				content: '<p>ok</p><a href=javascript:alert(1)>x</a>',
			});
			expect(await commentContent(comment.id)).not.toMatch(/javascript:/i);

			await expect(
				feed.createComment(auth, post.id, { content: "<script>x</script>" }),
			).rejects.toThrow(/comment/i);
		});
	});

	describe("community description", () => {
		it("stores plain text exactly and cleans HTML", async () => {
			await communityService.update(
				communityId,
				{ description: "Tom & Jerry" } as any,
				auth,
			);
			expect(await communityDescription()).toBe("Tom & Jerry");

			await communityService.update(
				communityId,
				{ description: '<p>ok</p><img src=x onerror=alert(1)>' } as any,
				auth,
			);
			const stored = await communityDescription();
			expect(stored).not.toMatch(/onerror/i);
			expect(stored).toContain("<p>ok</p>");
		});
	});

	describe("lesson description", () => {
		it("stores plain text exactly and cleans HTML", async () => {
			await courseService.updateLesson(auth, lessonId, {
				description: "if a < b",
			} as any);
			expect(await lessonDescription()).toBe("if a < b");

			await courseService.updateLesson(auth, lessonId, {
				description: '<p>ok</p><img src=x onerror=alert(1)>',
			} as any);
			const stored = await lessonDescription();
			expect(stored).not.toMatch(/onerror/i);
			expect(stored).toContain("<p>ok</p>");
		});
	});
});
