import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - A course card names its instructor and its community, so the list row
 * carries both. The names have to arrive with the row: a card that asked per tile
 * would cost twenty requests for a page of twenty.
 */

const AUTH = "auth:list-names";

let app: Hono;
let token = "";
const ids: Record<string, number> = {};

const sql = async (statement: string) =>
	(await getDb().execute(statement)).rows as any[];
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	await sql(`DELETE FROM courses WHERE slug LIKE 'ln-%'`);
	await sql(`DELETE FROM communities WHERE slug LIKE 'ln-%'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'ln.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'ln.%@hive.test'`);
};

/* @info - The list endpoint answers `{data:{data, meta}}`, so the rows are one
 * level below `data.data`; keep that in one place. */
const rowsOf = (body: any): Record<string, any>[] => {
	const payload = body?.data?.data;
	return (Array.isArray(payload) ? payload : payload?.data) ?? [];
};

/* @info - Rows are found by slug, and the suite's own fixtures guarantee they
 * exist; this keeps the reads strict without a non-null assertion at each call. */
const rowOf = (rows: Record<string, any>[], slug: string) => {
	const row = rows.find((r) => r.slug === slug);
	if (!row) throw new Error(`no course row for ${slug}`);
	return row;
};

const get = async (path: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});
	return {
		status: res.status,
		body: (await res.json().catch(() => null)) as any,
	};
};

beforeAll(async () => {
	await connectPostgresDB(() => {});
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	ids.instructor = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Ada', 'Okoro', 'ln.instructor@hive.test', true) RETURNING id`,
		)
	).id;
	ids.solo = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Bode', '', 'ln.solo@hive.test', true) RETURNING id`,
		)
	).id;
	ids.owner = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Chi', 'Eze', 'ln.owner@hive.test', true) RETURNING id`,
		)
	).id;
	ids.viewer = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Dayo', 'Bello', 'ln.viewer@hive.test', true) RETURNING id`,
		)
	).id;

	ids.community = (
		await one(
			`INSERT INTO communities (name, slug, owner_id) VALUES ('List Names Community', 'ln-community', ${ids.owner}) RETURNING id`,
		)
	).id;

	/* @info - courses.community_id is NOT NULL, so every course belongs to a
	 * community; the null branch stays in the payload for an older row only. */
	await sql(
		`INSERT INTO courses (title, slug, instructor_id, community_id, status, visibility) VALUES
			('With Community', 'ln-with', ${ids.instructor}, ${ids.community}, 'published', 'public'),
			('Second', 'ln-second', ${ids.instructor}, ${ids.community}, 'published', 'public'),
			('Solo Teacher', 'ln-solo', ${ids.solo}, ${ids.community}, 'published', 'public')`,
	);

	token = jwt.generateToken(AUTH);
	await cache.set(AUTH, {
		id: ids.viewer,
		email: "ln.viewer@hive.test",
		firstName: "Dayo",
		roles: ["student"],
		isAuthenticated: true,
	});
});

afterAll(async () => {
	await cleanup();
});

describe("course list rows", () => {
	it("carry the instructor and community names", async () => {
		const res = await get("/courses?limit=50");

		expect(res.status).toBe(200);
		const rows = rowsOf(res.body);
		const withCommunity = rowOf(rows, "ln-with");

		expect(withCommunity.instructorName).toBe("Ada Okoro");
		expect(withCommunity.communityName).toBe("List Names Community");
	});

	it("name the community on every course that has one", async () => {
		const res = await get("/courses?limit=50");
		const rows = rowsOf(res.body);
		const second = rowOf(rows, "ln-second");

		expect(second.communityName).toBe("List Names Community");
		expect(second.instructorName).toBe("Ada Okoro");
	});

	it("trim the trailing space when the instructor has no surname", async () => {
		const res = await get("/courses?limit=50");
		const rows = rowsOf(res.body);
		const solo = rowOf(rows, "ln-solo");

		expect(solo.instructorName).toBe("Bode");
	});

	it("keep every field the row had before", async () => {
		const res = await get("/courses?limit=50");
		const rows = rowsOf(res.body);
		const row = rowOf(rows, "ln-with");

		expect(row).toMatchObject({
			title: "With Community",
			instructorId: ids.instructor,
			communityId: ids.community,
			isFree: true,
		});
	});
});
