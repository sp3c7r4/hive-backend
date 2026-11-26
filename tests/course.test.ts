import { describe, expect, it } from "vitest";
import { testApp } from "./setup";

const auth = { "Content-Type": "application/json" };

describe("POST /api/v1/courses", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/courses", {
			method: "POST",
			body: JSON.stringify({ communityId: 1, title: "Test Course" }),
			headers: auth,
		});
		expect(res.status).toBe(401);
	});
});

/* @info - GET /courses is public since the landing page lists published courses
 * before sign-in, so it is not a 401 case. Its contract, including the filter and
 * the anonymous read, is covered by tests/public-listings-api.test.ts. */
describe("GET /api/v1/courses/:id", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/courses/1", { headers: auth });
		expect(res.status).toBe(401);
	});
});

describe("POST /api/v1/courses/:courseId/modules", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/courses/1/modules", {
			method: "POST",
			body: JSON.stringify({ title: "Module 1" }),
			headers: auth,
		});
		expect(res.status).toBe(401);
	});
});

describe("GET /api/v1/courses/:courseId/modules", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/courses/1/modules", {
			headers: auth,
		});
		expect(res.status).toBe(401);
	});
});

describe("POST /api/v1/modules/:moduleId/lessons", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/modules/1/lessons", {
			method: "POST",
			body: JSON.stringify({ title: "Lesson 1" }),
			headers: auth,
		});
		expect(res.status).toBe(401);
	});
});

describe("GET /api/v1/modules/:moduleId/lessons", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request("/api/v1/modules/1/lessons", {
			headers: auth,
		});
		expect(res.status).toBe(401);
	});
});

describe("POST /api/v1/courses/:courseId/modules/:moduleId/lessons/:lessonId/generate-meeting", () => {
	it("returns 401 without auth", async () => {
		const res = await testApp.request(
			"/api/v1/courses/1/modules/1/lessons/1/generate-meeting",
			{
				method: "POST",
				body: JSON.stringify({
					provider: "google",
					summary: "Test Meeting",
					startTime: "2026-08-02T10:00:00Z",
					endTime: "2026-08-02T11:00:00Z",
				}),
				headers: auth,
			},
		);
		expect(res.status).toBe(401);
	});
});
