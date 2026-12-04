import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "@/config";
import { revalidateBlog } from "@/modules/blog/blog.revalidate";

/* @info - Publishing must never fail because the cache call did: every failure resolves. */
describe("revalidateBlog", () => {
	beforeEach(() => {
		Object.assign(config, {
			revalidateSecret: "s".repeat(40),
			siteUrl: "https://site.example.com",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		Object.assign(config, {
			revalidateSecret: "s".repeat(40),
			siteUrl: "https://site.example.com",
		});
	});

	it("posts the slug with the secret header to the site", async () => {
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("{}", { status: 200 }));
		await revalidateBlog("welcome-to-hive");
		const [url, init] = spy.mock.calls[0]!;
		expect(url).toBe("https://site.example.com/api/revalidate");
		expect(
			(init!.headers as Record<string, string>)["x-revalidate-secret"],
		).toBe("s".repeat(40));
		expect(JSON.parse(init!.body as string)).toEqual({
			slug: "welcome-to-hive",
		});
	});

	it("does not call out when the secret is unset", async () => {
		Object.assign(config, { revalidateSecret: undefined });
		const spy = vi.spyOn(globalThis, "fetch");
		await revalidateBlog("x-post");
		expect(spy).not.toHaveBeenCalled();
	});

	it("swallows a network error and a refusal", async () => {
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new Error("down"));
		await expect(revalidateBlog("x-post")).resolves.toBeUndefined();
		spy.mockResolvedValueOnce(new Response("no", { status: 401 }));
		await expect(revalidateBlog("x-post")).resolves.toBeUndefined();
	});
});
