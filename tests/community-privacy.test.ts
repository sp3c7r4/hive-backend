import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - Two reads that leaked more than they should.
 *
 * 1. `GET /communities/:slug/analytics` answers revenue and enrolment counts. It
 *    sat behind `jwt.validateToken` alone, so any signed-in user could read any
 *    community's numbers. Owner or admin only.
 * 2. `GET /communities/:slug/members` answers a member list, and it was open to
 *    every member of the community with each row's email, pending applicants
 *    included. A plain member gets the active roster without emails; the owner
 *    and admins keep both.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const OWNER_AUTH = "auth:privacy-owner";
const ADMIN_AUTH = "auth:privacy-admin";
const MEMBER_AUTH = "auth:privacy-member";
const PENDING_AUTH = "auth:privacy-pending";
const OUTSIDER_AUTH = "auth:privacy-outsider";

const OWNER_EMAIL = "privacy.owner@hive.test";
const ADMIN_EMAIL = "privacy.admin@hive.test";
const MEMBER_EMAIL = "privacy.member@hive.test";
const PENDING_EMAIL = "privacy.pending@hive.test";
const OUTSIDER_EMAIL = "privacy.outsider@hive.test";

const SLUG = "privacy-test-community";

let db: ReturnType<typeof getDb>;
let app: Hono;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	await sql(
		`DELETE FROM community_members WHERE community_id IN (SELECT id FROM communities WHERE slug = '${SLUG}')`,
	);
	await sql(`DELETE FROM communities WHERE slug = '${SLUG}'`);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'privacy.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'privacy.%@hive.test'`);
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	return { status: res.status, body: (await res.json()) as any };
};

/** Both controllers answer `sendSuccessResponse(c, { message, data })`. */
const dataOf = (body: any) => body?.data?.data ?? body?.data ?? [];

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	const mkUser = async (key: string, email: string) =>
		(
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${key}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;

	ids.owner = await mkUser("Owner", OWNER_EMAIL);
	ids.admin = await mkUser("Admin", ADMIN_EMAIL);
	ids.member = await mkUser("Member", MEMBER_EMAIL);
	ids.pending = await mkUser("Pending", PENDING_EMAIL);
	ids.outsider = await mkUser("Outsider", OUTSIDER_EMAIL);

	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${ids.owner}, 'instructor')`,
	);
	await sql(
		`INSERT INTO user_roles (user_id, role) VALUES (${ids.member}, 'student')`,
	);

	const communityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id, is_paid, price) VALUES ('Privacy Test', '${SLUG}', ${ids.owner}, false, 0) RETURNING id`,
		)
	).id as number;

	/* The owner holds a membership row too, member_role 'owner': the community
	 * guards read that row, not communities.owner_id. */
	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids.owner}, 'instructor', 'owner', 'active')`,
	);

	for (const [key, memberRole, status] of [
		["admin", "admin", "active"],
		["member", "member", "active"],
		["pending", "member", "pending"],
	] as const) {
		await sql(
			`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ids[key]}, 'student', '${memberRole}', '${status}')`,
		);
	}

	const sessions: [string, string, number, string, string[]][] = [
		[OWNER_AUTH, "owner", ids.owner as number, OWNER_EMAIL, ["instructor"]],
		[ADMIN_AUTH, "admin", ids.admin as number, ADMIN_EMAIL, ["student"]],
		[MEMBER_AUTH, "member", ids.member as number, MEMBER_EMAIL, ["student"]],
		[
			PENDING_AUTH,
			"pending",
			ids.pending as number,
			PENDING_EMAIL,
			["student"],
		],
		[
			OUTSIDER_AUTH,
			"outsider",
			ids.outsider as number,
			OUTSIDER_EMAIL,
			["student"],
		],
	];
	for (const [authKey, short, id, email, roles] of sessions) {
		tokens[short] = jwt.generateToken(authKey);
		await cache.set(authKey, {
			id,
			email,
			firstName: "Tester",
			roles,
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	const cache = CacheService.getInstance();
	for (const key of [
		OWNER_AUTH,
		ADMIN_AUTH,
		MEMBER_AUTH,
		PENDING_AUTH,
		OUTSIDER_AUTH,
	]) {
		await cache.delete(key);
	}
	await cleanup();
});

describe("GET /communities/:slug/analytics", () => {
	it("refuses a community member who is not an admin", async () => {
		const res = await get(
			`/communities/${SLUG}/analytics`,
			tokens.member ?? "",
		);

		expect(res.status).toBe(403);
		expect(res.body.success).toBe(false);
	});

	it("refuses a signed-in user with no membership at all", async () => {
		const res = await get(
			`/communities/${SLUG}/analytics`,
			tokens.outsider ?? "",
		);

		expect(res.status).toBe(403);
	});

	it("answers the owner and an admin", async () => {
		for (const key of ["owner", "admin"]) {
			const res = await get(
				`/communities/${SLUG}/analytics`,
				tokens[key] ?? "",
			);
			expect(res.status).toBe(200);
			expect(res.body.success).toBe(true);
		}
	});
});

describe("GET /communities/:slug/members", () => {
	it("shows a plain member the roster without emails and without applicants", async () => {
		const res = await get(`/communities/${SLUG}/members`, tokens.member ?? "");

		expect(res.status).toBe(200);
		const rows = dataOf(res.body);
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(row).not.toHaveProperty("email");
			expect(row.status).toBe("active");
		}
	});

	it("keeps emails and pending applicants for the owner", async () => {
		const res = await get(`/communities/${SLUG}/members`, tokens.owner ?? "");

		expect(res.status).toBe(200);
		const rows = dataOf(res.body);
		const emails = rows.map((r: any) => r.email);
		expect(emails).toContain(MEMBER_EMAIL);
		expect(rows.some((r: any) => r.status === "pending")).toBe(true);
	});

	it("refuses a non-member", async () => {
		const res = await get(
			`/communities/${SLUG}/members`,
			tokens.outsider ?? "",
		);

		expect(res.status).toBe(403);
	});

	it("refuses a pending applicant the full roster", async () => {
		const res = await get(`/communities/${SLUG}/members`, tokens.pending ?? "");

		expect([200, 403]).toContain(res.status);
		if (res.status === 200) {
			for (const row of dataOf(res.body)) {
				expect(row).not.toHaveProperty("email");
			}
		}
	});
});
