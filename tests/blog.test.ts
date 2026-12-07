import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { BlogFieldError, BlogMessages } from "@/modules/blog/blog.message";
import { BlogService } from "@/modules/blog/blog.service";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";

/**
 * @info - The blog is the one place an admin writes public HTML, so its rules are contracts:
 * a new post is a draft, the first publish date sticks, a published slug never moves (the
 * URL is indexed), drafts are invisible, and a duplicate slug answers as a field map the
 * editor can put under the input. Runs against the real database like the other suites.
 */
describe("blog", () => {
	const service = BlogService.getInstance();
	/* @info - Publishing queues one email per recipient. Spied rather than really enqueued so
	 * the suite never leaves mail jobs for a worker to send to fixture addresses. */
	const queued = { add: vi.fn().mockResolvedValue(undefined) };
	let app: import("hono").Hono;

	const stamp = Date.now();
	const P = `blog-test-${stamp}`;
	const tokens: Record<string, string> = {};
	const ids: Record<string, number> = {};

	const sql = async (statement: string) =>
		(await getDb().execute(statement)).rows as any[];
	const one = async (statement: string) => (await sql(statement))[0];

	const cleanup = async () => {
		await sql(`DELETE FROM blog_posts WHERE slug LIKE '${P}-%'`);
		await sql(
			`DELETE FROM notifications WHERE metadata->>'slug' LIKE '${P}-%'`,
		);
		await sql(
			`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'blog.${stamp}%')`,
		);
		await sql(`DELETE FROM users WHERE email LIKE 'blog.${stamp}%'`);
	};

	const base = {
		title: "A test post title",
		excerpt: "An excerpt long enough to pass the twenty character minimum.",
		content: "## Heading\n\nBody text.",
	};

	const make = (suffix: string, extra: Record<string, unknown> = {}) =>
		service.create({ ...base, slug: `${P}-${suffix}`, ...extra });

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		await cleanup();

		vi.spyOn(EmailQueueService.getInstance(), "add").mockImplementation(
			queued.add,
		);

		const jwt = JwtService.getInstance();
		const cache = CacheService.getInstance();
		const { testApp } = await import("./setup");
		app = testApp;

		const mkUser = async (name: string, role: string) => {
			const row = await one(
				`INSERT INTO users (first_name, last_name, email, onboarded)
				 VALUES ('${name}', 'Tester', 'blog.${stamp}.${name}@hive.test', true) RETURNING id`,
			);
			const id = Number(row.id);
			await sql(
				`INSERT INTO user_roles (user_id, role) VALUES (${id}, '${role}')`,
			);
			return id;
		};

		ids.admin = await mkUser("admin", "admin");
		ids.student = await mkUser("student", "student");

		for (const [short, id] of [
			["admin", ids.admin],
			["student", ids.student],
		] as const) {
			const key = `auth:blog-${P}-${short}`;
			await cache.set(key, {
				id,
				email: `blog.${stamp}.${short}@hive.test`,
				firstName: "Tester",
				roles: [short],
				isAuthenticated: true,
			});
			tokens[short] = jwt.generateToken(key);
		}
	});

	afterAll(async () => {
		await cleanup();
	});

	describe("service rules", () => {
		it("creates a draft with no publish date and a reading time", async () => {
			const post = await make("draft");
			expect(post.status).toBe("draft");
			expect(post.publishedAt).toBeNull();
			expect(post.readMinutes).toBeGreaterThanOrEqual(1);
			expect(typeof post.updatedAt).toBe("string");
		});

		it("refuses a duplicate slug as a field error", async () => {
			await make("dup");
			const error = await make("dup").catch((e) => e);
			expect(error).toBeInstanceOf(BlogFieldError);
			expect(error.field).toBe("slug");
			expect(error.message).toBe(BlogMessages.SLUG_TAKEN);
		});

		it("sets the publish date once and keeps it across unpublish and republish", async () => {
			const post = await make("publish");
			const published = await service.update(post.id, { status: "published" });
			expect(published.publishedAt).not.toBeNull();

			const unpublished = await service.update(post.id, { status: "draft" });
			expect(unpublished.status).toBe("draft");
			expect(unpublished.publishedAt).toBe(published.publishedAt);

			const republished = await service.update(post.id, {
				status: "published",
			});
			expect(republished.publishedAt).toBe(published.publishedAt);
		});

		it("locks the slug once published, even after unpublishing", async () => {
			const post = await make("locked");
			await service.update(post.id, { status: "published" });
			await service.update(post.id, { status: "draft" });

			const error = await service
				.update(post.id, { slug: `${P}-locked-moved` })
				.catch((e) => e);
			expect(error).toBeInstanceOf(BlogFieldError);
			expect(error.message).toBe(BlogMessages.SLUG_LOCKED);

			// re-sending the same slug is a no-op, not an error
			await expect(
				service.update(post.id, { slug: post.slug, title: "Renamed" }),
			).resolves.toMatchObject({ slug: post.slug, title: "Renamed" });
		});

		it("allows a slug change before the first publish", async () => {
			const post = await make("draftslug");
			const updated = await service.update(post.id, {
				slug: `${P}-draftslug-moved`,
			});
			expect(updated.slug).toBe(`${P}-draftslug-moved`);
		});

		it("does not reset the category on a publish-only update", async () => {
			const post = await make("category", { category: "Teaching" });
			const published = await service.update(post.id, { status: "published" });
			expect(published.category).toBe("Teaching");
		});

		it("keeps drafts out of the public list and orders by publish date", async () => {
			const older = await make("older");
			await service.update(older.id, { status: "published" });
			const newer = await make("newer");
			await service.update(newer.id, { status: "published" });
			await make("hidden-draft");

			const list = await service.publicList({ page: 1, limit: 50 });
			const slugs = list.items.map((p) => p.slug);
			expect(slugs).toContain(older.slug);
			expect(slugs).toContain(newer.slug);
			expect(slugs).not.toContain(`${P}-hidden-draft`);
			expect(slugs.indexOf(newer.slug)).toBeLessThan(slugs.indexOf(older.slug));
		});

		it("counts reactions per emoji and toggles one visitor off again", async () => {
			const post = await make("react");
			await service.update(post.id, { status: "published" });

			const start = await service.reactionCounts(post.slug);
			expect(start["👏"]).toBe(0);

			await service.toggleReaction(post.slug, "👏", "visitor-one-1234");
			await service.toggleReaction(post.slug, "🔥", "visitor-two-1234");
			const after = await service.reactionCounts(post.slug);
			expect(after["👏"]).toBe(1);
			expect(after["🔥"]).toBe(1);

			// the same visitor pressing the same emoji removes it
			const removed = await service.toggleReaction(
				post.slug,
				"👏",
				"visitor-one-1234",
			);
			expect(removed["👏"]).toBe(0);
			expect(removed["🔥"]).toBe(1);
		});

		it("notifies only the roles the admin named, once, on the first publish", async () => {
			const post = await make("announce");
			queued.add.mockClear();

			const total = Number(
				(
					(
						await sql(
							`SELECT count(*)::int AS total FROM user_roles WHERE role = 'student'`,
						)
					)[0] as { total: number }
				).total,
			);

			const emailed = Number(
				(
					(
						await sql(
							`SELECT count(*)::int AS total FROM user_roles r JOIN users u ON u.id = r.user_id WHERE r.role = 'student' AND u.email IS NOT NULL`,
						)
					)[0] as { total: number }
				).total,
			);

			const published = await service.update(post.id, {
				status: "published",
				notifyRoles: ["student"],
			});
			expect(published.notified).toBe(total);
			/* @info - A managed child has no address, so only students with an email get mail. */
			expect(queued.add).toHaveBeenCalledTimes(emailed);

			const rows = await sql(
				`SELECT user_id, type, role, metadata FROM notifications
				 WHERE type = 'blog' AND metadata->>'slug' = '${post.slug}'`,
			);
			expect(rows).toHaveLength(total);
			expect(rows.some((row) => Number(row.user_id) === ids.student)).toBe(
				true,
			);
			expect(rows.every((row) => row.role === "student")).toBe(true);

			// editing a live article must not notify anyone again
			queued.add.mockClear();
			const edited = await service.update(post.id, {
				title: "Renamed after publish",
				notifyRoles: ["student"],
			});
			expect(edited.notified).toBeUndefined();
			expect(queued.add).not.toHaveBeenCalled();
		});

		it("skips email for an unsubscribed user, keeps the in-app notice, and adds the unsubscribe headers", async () => {
			const post = await make("unsub");
			await sql(
				`UPDATE users SET marketing_emails_off_at = now() WHERE id = ${ids.student}`,
			);
			queued.add.mockClear();
			const total = Number(
				(
					(
						await sql(
							`SELECT count(*)::int AS total FROM user_roles r JOIN users u ON u.id = r.user_id WHERE r.role = 'student' AND u.email IS NOT NULL`,
						)
					)[0] as { total: number }
				).total,
			);
			try {
				await service.update(post.id, {
					status: "published",
					notifyRoles: ["student"],
				});
				const sent = queued.add.mock.calls.map((call) => call[1]);
				expect(sent).toHaveLength(total - 1);
				expect(
					sent.some((job) => job.message.to.includes(`${stamp}.student@`)),
				).toBe(false);
				const headers = sent[0].message.headers;
				expect(headers["List-Unsubscribe"]).toMatch(
					/\/api\/v1\/email\/unsubscribe\/\d+\./,
				);
				expect(headers["List-Unsubscribe-Post"]).toBe(
					"List-Unsubscribe=One-Click",
				);
				const notices = await sql(
					`SELECT 1 FROM notifications WHERE user_id = ${ids.student} AND metadata->>'slug' = '${post.slug}'`,
				);
				expect(notices).toHaveLength(1);
			} finally {
				await sql(
					`UPDATE users SET marketing_emails_off_at = NULL WHERE id = ${ids.student}`,
				);
			}
		});

		it("announces once when the same publish arrives twice at the same time", async () => {
			const post = await make("double-publish");
			queued.add.mockClear();
			const send = () =>
				service.update(post.id, { status: "published", notifyRoles: ["student"] });
			const [a, b] = await Promise.all([send(), send()]);
			const winners = [a, b].filter((r) => r.notified !== undefined);
			expect(winners).toHaveLength(1);
			const mine = queued.add.mock.calls.filter((call) =>
				call[1].message.to.includes(`${stamp}.student@`),
			);
			expect(mine).toHaveLength(1);
			const notices = await sql(
				`SELECT 1 FROM notifications WHERE user_id = ${ids.student} AND metadata->>'slug' = '${post.slug}'`,
			);
			expect(notices).toHaveLength(1);
		});

		it("refuses reactions on a draft", async () => {
			const draft = await make("react-draft");
			await expect(
				service.toggleReaction(draft.slug, "👏", "visitor-three-12"),
			).rejects.toThrow();
		});

		it("answers the same 404 for a draft and for an unknown slug", async () => {
			const draft = await make("secret");
			const draftError = await service
				.publicGetBySlug(draft.slug)
				.catch((e) => e);
			const unknownError = await service
				.publicGetBySlug(`${P}-nope`)
				.catch((e) => e);
			expect(draftError.message).toBe(BlogMessages.NOT_FOUND);
			expect(unknownError.message).toBe(BlogMessages.NOT_FOUND);
		});

		it("stores the body as cleaned HTML, keeping an image and dropping its handler", async () => {
			const post = await make("html", {
				content:
					'<h2>Heading</h2><p onclick="alert(1)">ok</p>' +
					'<img src="https://cdn.tryhive.app/images/feed/x.webp" alt="shot" onerror="alert(1)">' +
					'<img src="javascript:alert(1)" alt="bad">',
			});
			const detail = await service.publicGetBySlug(
				(await service.update(post.id, { status: "published" })).slug,
			);
			expect(detail.content).toContain("<h2>Heading</h2>");
			expect(detail.content).toContain("<p>ok</p>");
			expect(detail.content).toContain("images/feed/x.webp");
			expect(detail.content).toContain('alt="shot"');
			expect(detail.content).not.toMatch(/onclick|onerror/i);
			expect(detail.content).not.toMatch(/javascript:/i);
		});

		it("returns updatedAt on the public detail", async () => {
			const post = await make("updated");
			await service.update(post.id, { status: "published" });
			const detail = await service.publicGetBySlug(post.slug);
			expect(detail.updatedAt).toBeTruthy();
			expect(detail.content).toContain("## Heading");
		});

		it("deletes the row and frees the slug", async () => {
			const post = await make("delete");
			await service.remove(post.id);
			await expect(service.publicGetBySlug(post.slug)).rejects.toThrow();
			await expect(
				service.create({ ...base, slug: post.slug }),
			).resolves.toMatchObject({ slug: post.slug, status: "draft" });
		});
	});

	describe("routes", () => {
		const request = async (
			path: string,
			init: { method?: string; token?: string; body?: unknown } = {},
		) => {
			const res = await app.request(`/api/v1${path}`, {
				method: init.method ?? "GET",
				headers: {
					"Content-Type": "application/json",
					...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
				},
				...(init.body ? { body: JSON.stringify(init.body) } : {}),
			});
			return {
				status: res.status,
				body: (await res.json().catch(() => null)) as any,
			};
		};

		it("serves both public endpoints to an anonymous visitor", async () => {
			const post = await make("public");
			await service.update(post.id, { status: "published" });

			const list = await request("/blog/posts");
			expect(list.status).toBe(200);
			expect(Array.isArray(list.body.data.items)).toBe(true);

			const detail = await request(`/blog/posts/${post.slug}`);
			expect(detail.status).toBe(200);
			expect(detail.body.data.slug).toBe(post.slug);
		});

		it("401s an anonymous admin call and 403s a student", async () => {
			expect((await request("/admin/blog/posts")).status).toBe(401);
			expect(
				(await request("/admin/blog/posts", { token: tokens.student })).status,
			).toBe(403);
		});

		it("returns blog data to an admin (a 403 alone would not prove routing)", async () => {
			const res = await request("/admin/blog/posts", { token: tokens.admin });
			expect(res.status).toBe(200);
			expect(Array.isArray(res.body.data.items)).toBe(true);
			expect(res.body.data.items.some((p: any) => p.slug.startsWith(P))).toBe(
				true,
			);
		});

		it("lets an anonymous visitor react, and rejects an emoji outside the set", async () => {
			const post = await make("react-http");
			await service.update(post.id, { status: "published" });

			const counts = await request(`/blog/posts/${post.slug}/reactions`);
			expect(counts.status).toBe(200);
			expect(counts.body.data["👏"]).toBe(0);

			const toggled = await request(`/blog/posts/${post.slug}/reactions`, {
				method: "POST",
				body: { emoji: "🙌", visitorKey: "visitor-http-1234" },
			});
			expect(toggled.status).toBe(200);
			expect(toggled.body.data["🙌"]).toBe(1);

			const bad = await request(`/blog/posts/${post.slug}/reactions`, {
				method: "POST",
				body: { emoji: "🍕", visitorKey: "visitor-http-1234" },
			});
			expect(bad.status).toBe(400);

			const badKey = await request(`/blog/posts/${post.slug}/reactions`, {
				method: "POST",
				body: { emoji: "🙌", visitorKey: "short" },
			});
			expect(badKey.status).toBe(400);
		});

		it("creates, publishes and rejects a duplicate slug as a field map", async () => {
			const created = await request("/admin/blog/posts", {
				method: "POST",
				token: tokens.admin,
				body: { ...base, slug: `${P}-http` },
			});
			expect(created.status).toBe(201);
			expect(created.body.data.data.status).toBe("draft");

			const published = await request(
				`/admin/blog/posts/${created.body.data.data.id}`,
				{ method: "PATCH", token: tokens.admin, body: { status: "published" } },
			);
			expect(published.status).toBe(200);
			expect(published.body.data.data.publishedAt).toBeTruthy();

			const duplicate = await request("/admin/blog/posts", {
				method: "POST",
				token: tokens.admin,
				body: { ...base, slug: `${P}-http` },
			});
			expect(duplicate.status).toBe(400);
			expect(duplicate.body.error).toEqual({
				slug: BlogMessages.SLUG_TAKEN,
			});

			const badBody = await request("/admin/blog/posts", {
				method: "POST",
				token: tokens.admin,
				body: { ...base, slug: "Not A Slug" },
			});
			expect(badBody.status).toBe(400);
			expect(Object.keys(badBody.body.error)).toContain("slug");
		});
	});
});
