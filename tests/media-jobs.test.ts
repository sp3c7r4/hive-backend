import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { MediaQueueService } from "@/services/queues/media.queue.service";

/**
 * @info - The rules that decide a media job, without Google, S3 or LibreOffice:
 * ownership, the mime gate, the 5 GB ceiling, the 409 dedupe and job visibility.
 * The Drive read is injected, so nothing here leaves the machine.
 *
 * The worker is not started, so enqueued jobs stay waiting: no transfer happens.
 */

const AUTH_OWNER = "auth:mj-owner";
const AUTH_OTHER = "auth:mj-other";
const AUTH_OWNER_2 = "auth:mj-owner2";

let app: Hono;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};
const queue = MediaQueueService.getInstance();
const createdJobs: string[] = [];

const sql = async (statement: string) => {
	const result = await getDb().execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	for (const jobId of createdJobs) {
		await (await queue.findJob(jobId))?.remove().catch(() => {});
	}
	await sql(
		`DELETE FROM lessons WHERE module_id IN (SELECT id FROM modules WHERE title = 'MJ Module')`,
	);
	await sql(
		`DELETE FROM modules WHERE course_id IN (SELECT id FROM courses WHERE slug = 'mj-course')`,
	);
	await sql(`DELETE FROM courses WHERE slug = 'mj-course'`);
	await sql(`DELETE FROM communities WHERE slug = 'mj-community'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'mj.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'mj.%@hive.test'`);
};

const post = async (path: string, token: string, body?: unknown) => {
	const res = await app.request(`/api/v1${path}`, {
		method: "POST",
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body ?? {}),
	});
	return {
		status: res.status,
		body: (await res.json().catch(() => null)) as any,
	};
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});
	return {
		status: res.status,
		body: (await res.json().catch(() => null)) as any,
	};
};

const lessonRow = async (id: number) =>
	one(
		`SELECT media_source, drive_file_id, media_job_id, video_url, pdf_url FROM lessons WHERE id = ${id}`,
	);

beforeAll(async () => {
	await connectPostgresDB(() => {});
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	const mkUser = async (first: string, email: string) =>
		(
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${first}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;

	ids.owner = await mkUser("Owner", "mj.owner@hive.test");
	ids.other = await mkUser("Other", "mj.other@hive.test");
	ids.none = await mkUser("Student", "mj.student@hive.test");

	for (const key of ["owner", "other"] as const) {
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${ids[key]}, 'instructor')`,
		);
	}

	const community = await one(
		`INSERT INTO communities (name, slug, owner_id) VALUES ('MJ Community', 'mj-community', ${ids.owner}) RETURNING id`,
	);
	ids.community = community.id;

	const course = await one(
		`INSERT INTO courses (title, slug, instructor_id, community_id, status, visibility) VALUES ('MJ Course', 'mj-course', ${ids.owner}, ${ids.community}, 'published', 'public') RETURNING id`,
	);
	ids.course = course.id;

	const mod = await one(
		`INSERT INTO modules (course_id, title, sort_order) VALUES (${ids.course}, 'MJ Module', 1) RETURNING id`,
	);
	ids.module = mod.id;

	const lesson = await one(
		`INSERT INTO lessons (module_id, title, type, sort_order) VALUES (${ids.module}, 'MJ Video', 'video', 1) RETURNING id`,
	);
	ids.lesson = lesson.id;

	const deck = await one(
		`INSERT INTO lessons (module_id, title, type, pptx_url, sort_order) VALUES (${ids.module}, 'MJ Deck', 'pptx', 'https://cdn.tryhive.app/images/pptx/1/deck.pptx', 2) RETURNING id`,
	);
	ids.deck = deck.id;

	tokens.owner = jwt.generateToken(AUTH_OWNER);
	tokens.other = jwt.generateToken(AUTH_OTHER);
	tokens.none = jwt.generateToken(AUTH_OWNER_2);

	for (const [authKey, key, roles] of [
		[AUTH_OWNER, "owner", ["instructor"]],
		[AUTH_OTHER, "other", ["instructor"]],
		[AUTH_OWNER_2, "none", []],
	] as const) {
		await cache.set(authKey, {
			id: ids[key],
			email: `mj.${key}@hive.test`,
			firstName: "Tester",
			roles,
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	await cleanup();
});

describe("POST /lessons/:id/drive-source", () => {
	const video = {
		id: "drive-file-1",
		name: "lecture.mp4",
		mimeType: "video/mp4",
		size: 10_817_191,
	};

	it("refuses a name that is not a Drive id", async () => {
		const res = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.owner ?? "",
			{
				fileId: "short",
			},
		);

		expect(res.status).toBe(400);
	});

	it("refuses a file that is not a video", async () => {
		const { MediaJobService } = await import(
			"@/modules/media-jobs/media-jobs.service"
		);
		const service = MediaJobService.getInstance();
		service.driveReader = async () => ({
			...video,
			mimeType: "application/pdf",
		});

		const res = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.owner ?? "",
			{
				fileId: "drive-file-1",
			},
		);

		expect(res.status).toBe(400);
		expect(JSON.stringify(res.body)).toContain("not a video");
		const row = await lessonRow(ids.lesson as number);
		expect(row.media_job_id).toBeNull();
	});

	it("refuses a file over 5 GB, naming the limit", async () => {
		const { MediaJobService } = await import(
			"@/modules/media-jobs/media-jobs.service"
		);
		MediaJobService.getInstance().driveReader = async () => ({
			...video,
			size: 6 * 1024 * 1024 * 1024,
		});

		const res = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.owner ?? "",
			{
				fileId: "drive-file-1",
			},
		);

		expect(res.status).toBe(400);
		expect(JSON.stringify(res.body)).toContain("5 GB");
	});

	it("refuses another instructor's lesson without saying it exists", async () => {
		const { MediaJobService } = await import(
			"@/modules/media-jobs/media-jobs.service"
		);
		MediaJobService.getInstance().driveReader = async () => video;

		const res = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.other ?? "",
			{
				fileId: "drive-file-1",
			},
		);

		expect(res.status).toBe(404);
	});

	it("refuses a student", async () => {
		const res = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.none ?? "",
			{
				fileId: "drive-file-1",
			},
		);

		expect(res.status).toBe(403);
	});

	it("starts the job, remembers it on the lesson, then answers 409 to a repeat", async () => {
		const { MediaJobService } = await import(
			"@/modules/media-jobs/media-jobs.service"
		);
		const { MediaJobMessages } = await import(
			"@/modules/media-jobs/media-jobs.message"
		);
		MediaJobService.getInstance().driveReader = async () => video;

		const first = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.owner ?? "",
			{ fileId: "drive-file-1" },
		);

		expect(first.status).toBe(200);
		const jobId = first.body.data.data.jobId as string;
		createdJobs.push(jobId);
		expect(jobId).toBe(`lesson:${ids.lesson}:drive_ingest`);
		expect(first.body.data.message).toBe(MediaJobMessages.STARTED);

		const row = await lessonRow(ids.lesson as number);
		expect(row.media_source).toBe("drive");
		expect(row.drive_file_id).toBe("drive-file-1");
		expect(row.media_job_id).toBe(jobId);

		const second = await post(
			`/lessons/${ids.lesson}/drive-source`,
			tokens.owner ?? "",
			{ fileId: "drive-file-1" },
		);

		expect(second.status).toBe(409);
		expect(JSON.stringify(second.body)).toContain(jobId);
	});
});

describe("POST /lessons/:id/convert-deck", () => {
	it("refuses a lesson with no deck", async () => {
		const res = await post(
			`/lessons/${ids.lesson}/convert-deck`,
			tokens.owner ?? "",
		);

		expect(res.status).toBe(400);
		expect(JSON.stringify(res.body)).toContain("no PowerPoint file");
	});

	it("still starts a job under a name that is not a Drive id", async () => {
		const res = await post(
			`/lessons/${ids.deck}/convert-deck`,
			tokens.owner ?? "",
		);

		expect(res.status).toBe(200);
		const jobId = res.body.data.data.jobId as string;
		createdJobs.push(jobId);
		expect(jobId).toBe(`lesson:${ids.deck}:pptx_convert`);
		expect((await lessonRow(ids.deck as number)).media_job_id).toBe(jobId);
	});
});

describe("GET /media-jobs/:id", () => {
	it("answers the caller's own job with the shared vocabulary", async () => {
		const jobId = `lesson:${ids.deck}:pptx_convert`;
		const res = await get(`/media-jobs/${jobId}`, tokens.owner ?? "");
		const status = res.body.data.data;

		expect(res.status).toBe(200);
		expect(status.jobId).toBe(jobId);
		/* @info - Only the vocabulary is asserted, not one state: whether a worker
		 * is running decides how far the job has gone, and the answer has to be
		 * valid either way. */
		expect([
			"queued",
			"downloading",
			"converting",
			"uploading",
			"done",
			"failed",
		]).toContain(status.state);
		expect(status.percent === null || typeof status.percent === "number").toBe(
			true,
		);
		expect(status.message === null || typeof status.message === "string").toBe(
			true,
		);
	});

	it("answers 404 for someone else's job", async () => {
		const jobId = `lesson:${ids.deck}:pptx_convert`;
		const res = await get(`/media-jobs/${jobId}`, tokens.other ?? "");

		expect(res.status).toBe(404);
	});

	it("answers 404 for a job that does not exist", async () => {
		const res = await get(
			"/media-jobs/lesson:1:drive_ingest",
			tokens.owner ?? "",
		);

		expect(res.status).toBe(404);
	});

	it("answers 401 with no token", async () => {
		const res = await get("/media-jobs/lesson:1:drive_ingest", "");

		expect(res.status).toBe(401);
	});
});

describe("the queue id", () => {
	it("is derived from the lesson and the kind, not from the request", async () => {
		const { MediaQueueService: QueueService } = await import(
			"@/services/queues/media.queue.service"
		);
		const { JobNames } = await import("@/enums");

		expect(QueueService.jobId(42, JobNames.DRIVE_INGEST)).toBe(
			"lesson:42:drive_ingest",
		);
		expect(QueueService.jobId(42, JobNames.PPTX_CONVERT)).toBe(
			"lesson:42:pptx_convert",
		);
	});
});
