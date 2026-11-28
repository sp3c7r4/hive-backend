import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - The Drive consent lives in its own `user_credentials` row (provider
 * `google-drive`) so a revoked Drive grant can never break Google sign-in.
 *
 * Google is never called here: the token helper takes its refresh in as an argument,
 * so these cases prove the rules that matter and stay offline.
 *
 * Requires local Postgres + Redis, like every DB-backed test here.
 */

const USER_AUTH = "auth:gd-user";
const OTHER_AUTH = "auth:gd-other";
const EMAIL = "gd.owner@hive.test";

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
		`DELETE FROM user_credentials WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gd.%@hive.test')`,
	);
	await sql(
		`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gd.%@hive.test')`,
	);
	await sql(`DELETE FROM users WHERE email LIKE 'gd.%@hive.test'`);
};

const get = async (path: string, token: string) => {
	const res = await app.request(`/api/v1${path}`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});
	const body = (await res.json().catch(() => null)) as any;
	return { status: res.status, body };
};

const credentialRow = async () =>
	(await one(
		`SELECT provider, provider_account_id, tokens FROM user_credentials WHERE user_id = ${ids.user} AND provider = 'google-drive'`,
	)) ?? null;

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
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

	ids.user = await mkUser("Drive", EMAIL);
	ids.other = await mkUser("Other", "gd.other@hive.test");

	for (const key of ["user", "other"] as const) {
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${ids[key]}, 'instructor')`,
		);
	}

	tokens.user = jwt.generateToken(USER_AUTH);
	tokens.other = jwt.generateToken(OTHER_AUTH);

	for (const [authKey, key, id, email] of [
		[USER_AUTH, "user", ids.user as number, EMAIL],
		[OTHER_AUTH, "other", ids.other as number, "gd.other@hive.test"],
	] as const) {
		await cache.set(authKey, {
			id,
			email,
			firstName: "Tester",
			roles: ["instructor"],
			isAuthenticated: true,
		});
	}
});

afterAll(async () => {
	await cleanup();
});

describe("GET /google-drive/status", () => {
	it("answers not connected for a user with no consent", async () => {
		const res = await get("/google-drive/status", tokens.user ?? "");

		expect(res.status).toBe(200);
		expect(res.body.data.data).toEqual({ connected: false });
	});

	it("refuses a caller with no token", async () => {
		const res = await get("/google-drive/status", "");

		expect(res.status).toBe(401);
	});
});

describe("the Drive credential helper", () => {
	it("reads a live access token without refreshing", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		await sql(
			`INSERT INTO user_credentials (user_id, role, provider, provider_account_id, tokens) VALUES (${ids.user}, 'instructor', 'google-drive', 'gd-account', '{"accessToken":"live-token","refreshToken":"refresh-1","expiryDate":"${new Date(Date.now() + 60 * 60 * 1000).toISOString()}","scope":"https://www.googleapis.com/auth/drive.file"}')`,
		);

		let refreshed = false;
		const token = await service.accessTokenFor(ids.user as number, async () => {
			refreshed = true;
			return { accessToken: "unused" };
		});

		expect(token).toBe("live-token");
		expect(refreshed).toBe(false);
	});

	it("refreshes an expired token and persists what Google returns", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		await sql(
			`UPDATE user_credentials SET tokens = '{"accessToken":"stale","refreshToken":"refresh-1","expiryDate":"${new Date(Date.now() - 60_000).toISOString()}"}' WHERE user_id = ${ids.user} AND provider = 'google-drive'`,
		);

		const token = await service.accessTokenFor(
			ids.user as number,
			async () => ({
				accessToken: "fresh-token",
				refreshToken: "refresh-2",
				expiryDate: new Date(Date.now() + 3600_000).toISOString(),
			}),
		);

		expect(token).toBe("fresh-token");
		const row = await credentialRow();
		expect(row.tokens.accessToken).toBe("fresh-token");
		/* @info - Google rotates refresh tokens; the rotated one has to be kept or the
		 * next refresh fails. */
		expect(row.tokens.refreshToken).toBe("refresh-2");
	});

	it("marks the row disconnected when the grant was revoked", async () => {
		const { GoogleDriveService, GoogleDriveMessages } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		await sql(
			`UPDATE user_credentials SET tokens = '${JSON.stringify({ accessToken: "stale", refreshToken: "revoked", expiryDate: new Date(Date.now() - 60_000).toISOString() })}' WHERE user_id = ${ids.user} AND provider = 'google-drive'`,
		);

		await expect(
			service.accessTokenFor(ids.user as number, async () => {
				throw Object.assign(new Error("invalid_grant"), {
					response: { data: { error: "invalid_grant" } },
				});
			}),
		).rejects.toThrow(GoogleDriveMessages.RECONNECT);

		const status = await get("/google-drive/status", tokens.user ?? "");
		expect(status.body.data.data).toEqual({ connected: false });
	});

	it("refuses when the user never connected", async () => {
		const { GoogleDriveService, GoogleDriveMessages } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		await expect(
			service.accessTokenFor(ids.other as number, async () => ({
				accessToken: "never",
			})),
		).rejects.toThrow(GoogleDriveMessages.NOT_CONNECTED);
	});

	it("lets two Hive users hand Hive the same Google account", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();
		const tokens = {
			accessToken: "shared-account",
			refreshToken: "shared-refresh",
			expiryDate: new Date(Date.now() + 3600_000).toISOString(),
			scope: "https://www.googleapis.com/auth/drive.file",
		};

		/* @info - A school Drive one Google account covers two instructors. The old
		 * global (provider, account) index refused the second one with a duplicate
		 * key, which is what broke the consent callback. */
		await service.storeTokens(
			ids.user as number,
			"instructor",
			"shared-account",
			tokens,
		);
		await service.storeTokens(
			ids.other as number,
			"instructor",
			"shared-account",
			tokens,
		);

		const rows = await sql(
			`SELECT user_id FROM user_credentials WHERE provider = 'google-drive' AND provider_account_id = 'shared-account' ORDER BY user_id`,
		);
		expect(rows.length).toBe(2);
	});

	it("keeps one row per user, so reconnecting replaces it", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		await service.storeTokens(
			ids.user as number,
			"instructor",
			"gd-account-2",
			{
				accessToken: "second-account",
				refreshToken: "refresh-3",
				expiryDate: new Date(Date.now() + 3600_000).toISOString(),
				scope: "https://www.googleapis.com/auth/drive.file",
			},
		);

		const rows = await sql(
			`SELECT provider_account_id, tokens FROM user_credentials WHERE user_id = ${ids.user} AND provider = 'google-drive'`,
		);
		expect(rows.length).toBe(1);
		expect(rows[0].provider_account_id).toBe("gd-account-2");
		expect(rows[0].tokens.accessToken).toBe("second-account");
	});
});

describe("the connect URL", () => {
	it("asks for drive.file only, offline, with a state that is not the user id", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		const url = new URL(await service.connectUrl(ids.user as number));
		const state = url.searchParams.get("state") ?? "";

		expect(url.searchParams.get("scope")).toBe(
			"https://www.googleapis.com/auth/drive.file",
		);
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(decodeURIComponent(state)).not.toContain(String(ids.user));
	});

	it("exchanges a state it issued for that user", async () => {
		const { GoogleDriveService } = await import(
			"@/modules/google-drive/google-drive.service"
		);
		const service = GoogleDriveService.getInstance();

		const url = new URL(await service.connectUrl(ids.user as number));
		const state = url.searchParams.get("state") ?? "";
		const userId = await service.consumeState(state);

		expect(userId).toBe(ids.user);
		/* A state is single use: replaying the callback must not work. */
		await expect(service.consumeState(state)).rejects.toThrow();
	});
});
