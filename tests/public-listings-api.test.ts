import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";

/**
 * @info - The landing page reads /courses and /communities before anyone signs in.
 * Both listings must answer anonymously AND keep their public-only filters: opening
 * a listing must never turn a draft course or a hidden community into public data.
 */

const EMAIL = "public.listings@hive.test";
const PUBLIC_COURSE = "public-listings-public-course";
const DRAFT_COURSE = "public-listings-draft-course";
const PRIVATE_COURSE = "public-listings-private-course";
const PUBLIC_COMMUNITY = "public-listings-public-community";
const HIDDEN_COMMUNITY = "public-listings-hidden-community";

let db: ReturnType<typeof getDb>;
let app: Hono;

const sql = async (statement: string) =>
	(await db.execute(statement)).rows as any[];
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	await sql(
		`DELETE FROM modules WHERE course_id IN (SELECT id FROM courses WHERE slug LIKE 'public-listings-%')`,
	);
	await sql(`DELETE FROM courses WHERE slug LIKE 'public-listings-%'`);
	await sql(
		`DELETE FROM community_members WHERE community_id IN (SELECT id FROM communities WHERE slug LIKE 'public-listings-%')`,
	);
	await sql(`DELETE FROM communities WHERE slug LIKE 'public-listings-%'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE lower(email) = '${EMAIL}')`,
	);
	await sql(`DELETE FROM users WHERE lower(email) = '${EMAIL}'`);
};

/** @info - Anonymous request; rows sit three levels down the envelope. */
const list = async (path: string) => {
	const res = await app.request(path);
	const body = (await res.json()) as any;
	return {
		status: res.status,
		slugs: ((body?.data?.data?.data ?? []) as any[]).map((row) => row.slug),
	};
};

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;

	const ownerId = (
		await one(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('Public', 'Listings', '${EMAIL}', true) RETURNING id`,
		)
	).id as number;

	const publicCommunityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, visibility) VALUES ('Public Listings', '${PUBLIC_COMMUNITY}', ${ownerId}, 'public') RETURNING id`,
		)
	).id as number;

	await sql(
		`INSERT INTO communities (name, slug, owner_id, visibility) VALUES ('Public Listings Hidden', '${HIDDEN_COMMUNITY}', ${ownerId}, 'private')`,
	);

	await sql(
		`INSERT INTO courses (instructor_id, community_id, title, slug, status, visibility) VALUES
			(${ownerId}, ${publicCommunityId}, 'Public', '${PUBLIC_COURSE}', 'published', 'public'),
			(${ownerId}, ${publicCommunityId}, 'Draft', '${DRAFT_COURSE}', 'draft', 'public'),
			(${ownerId}, ${publicCommunityId}, 'Private', '${PRIVATE_COURSE}', 'published', 'private')`,
	);
});

afterAll(async () => {
	await cleanup();
});

describe("public landing listings", () => {
	it("serves published public courses without a token", async () => {
		const { status, slugs } = await list("/api/v1/courses?limit=100");

		expect(status).toBe(200);
		expect(slugs).toContain(PUBLIC_COURSE);
	});

	it("keeps draft and private courses out", async () => {
		const { slugs } = await list("/api/v1/courses?limit=100");

		expect(slugs).not.toContain(DRAFT_COURSE);
		expect(slugs).not.toContain(PRIVATE_COURSE);
	});

	it("serves public communities without a token", async () => {
		const { status, slugs } = await list("/api/v1/communities?limit=100");

		expect(status).toBe(200);
		expect(slugs).toContain(PUBLIC_COMMUNITY);
	});

	it("keeps hidden communities out", async () => {
		const { slugs } = await list("/api/v1/communities?limit=100");

		expect(slugs).not.toContain(HIDDEN_COMMUNITY);
	});

	it("still guards the signed-in course routes", async () => {
		const mine = await app.request("/api/v1/courses/mine");

		expect(mine.status).toBe(401);
	});
});
