import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";

/**
 * @info - Interactive mode flag (spec 2026-12-10): stored per form, saved through the ordinary
 * PATCH with the version rule, returned on the owner detail and the public GET, kept by duplicate.
 */
describe("forms interactive mode flag", () => {
	let app: import("hono").Hono;
	const stamp = Date.now();
	const tokens: Record<string, string> = {};
	const ids: Record<string, number> = {};
	let ipCounter = 0;
	const freshIp = () =>
		`10.${(stamp + 11) % 250}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter++ % 250) + 1}`;
	const sql = async (s: string) => (await getDb().execute(s)).rows as any[];

	const call = async (
		method: string,
		path: string,
		who?: string,
		body?: unknown,
	) => {
		const res = await app.request(`/api/v1${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				"x-forwarded-for": freshIp(),
				...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		let json: any = null;
		try {
			json = JSON.parse(text);
		} catch {}
		return { status: res.status, json, text, data: json?.data };
	};

	const field = {
		id: "f00000000001",
		type: "short_text",
		label: "Q",
		required: false,
	};
	const makeForm = async (who = "a") => {
		const created = await call("POST", "/forms", who, { title: "Interactive" });
		const patched = await call("PATCH", `/forms/${created.data.id}`, who, {
			version: created.data.version,
			definition: {
				sections: [{ id: "s00000000001", title: "One", fields: [field] }],
			},
		});
		return {
			id: created.data.id as number,
			slug: created.data.slug as string,
			version: patched.data.version as number,
		};
	};

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		vi.spyOn(EmailQueueService.getInstance(), "add").mockResolvedValue(
			undefined as never,
		);
		const { testApp } = await import("./setup");
		app = testApp;
		const jwt = JwtService.getInstance();
		const cache = CacheService.getInstance();
		for (const [short, role] of [
			["a", "instructor"],
			["b", "instructor"],
		] as const) {
			const [row] = await sql(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${short}', 'Inter', 'forms.inter.${stamp}.${short}@hive.test', true) RETURNING id`,
			);
			ids[short] = Number(row.id);
			await sql(
				`INSERT INTO user_roles (user_id, role) VALUES (${ids[short]}, '${role}')`,
			);
			const key = `auth:inter-${stamp}-${short}`;
			await cache.set(key, {
				id: ids[short],
				email: `forms.inter.${stamp}.${short}@hive.test`,
				firstName: "Inter",
				roles: [role],
				isAuthenticated: true,
			});
			tokens[short] = jwt.generateToken(key);
		}
	});
	afterAll(async () => {
		await sql(
			`DELETE FROM forms WHERE owner_id IN (SELECT id FROM users WHERE email LIKE 'forms.inter.${stamp}%')`,
		);
		await sql(
			`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'forms.inter.${stamp}%')`,
		);
		await sql(`DELETE FROM users WHERE email LIKE 'forms.inter.${stamp}%'`);
	});
	beforeEach(() =>
		sql(
			`UPDATE forms SET deleted_at = now() WHERE owner_id IN (${ids.a}, ${ids.b}) AND deleted_at IS NULL`,
		),
	);

	it("AC3 a new form is not interactive", async () => {
		const created = await call("POST", "/forms", "a", { title: "Plain" });
		expect(created.data.interactive).toBe(false);
	});

	it("AC2 PATCH saves the flag with the version rule and the owner detail returns it", async () => {
		const f = await makeForm();
		const on = await call("PATCH", `/forms/${f.id}`, "a", {
			version: f.version,
			interactive: true,
		});
		expect(on.status).toBe(200);
		expect(on.data.interactive).toBe(true);
		expect(on.data.version).toBe(f.version + 1);
		expect((await call("GET", `/forms/${f.id}`, "a")).data.interactive).toBe(
			true,
		);
		/* absent means leave it alone */
		const other = await call("PATCH", `/forms/${f.id}`, "a", {
			version: on.data.version,
			title: "Renamed",
		});
		expect(other.data.interactive).toBe(true);
		const off = await call("PATCH", `/forms/${f.id}`, "a", {
			version: other.data.version,
			interactive: false,
		});
		expect(off.data.interactive).toBe(false);
	});

	it("AC2 a stale version is 409, another instructor's form is 404, a non-boolean is a field error", async () => {
		const f = await makeForm();
		expect(
			(
				await call("PATCH", `/forms/${f.id}`, "a", {
					version: f.version - 1,
					interactive: true,
				})
			).status,
		).toBe(409);
		expect(
			(
				await call("PATCH", `/forms/${f.id}`, "b", {
					version: f.version,
					interactive: true,
				})
			).status,
		).toBe(404);
		const bad = await call("PATCH", `/forms/${f.id}`, "a", {
			version: f.version,
			interactive: "yes",
		});
		expect(bad.status).toBe(400);
		expect((await call("GET", `/forms/${f.id}`, "a")).data.interactive).toBe(
			false,
		);
	});

	it("AC2 the public GET returns the flag, and a draft is still 404", async () => {
		const f = await makeForm();
		await call("PATCH", `/forms/${f.id}`, "a", {
			version: f.version,
			interactive: true,
		});
		expect((await call("GET", `/forms/public/${f.slug}`)).status).toBe(404);
		await call("POST", `/forms/${f.id}/publish`, "a");
		const pub = await call("GET", `/forms/public/${f.slug}`);
		expect(pub.status).toBe(200);
		expect(pub.data.interactive).toBe(true);
		const plain = await makeForm();
		await call("POST", `/forms/${plain.id}/publish`, "a");
		expect(
			(await call("GET", `/forms/public/${plain.slug}`)).data.interactive,
		).toBe(false);
	});

	it("AC3 duplicating a form keeps the flag", async () => {
		const f = await makeForm();
		await call("PATCH", `/forms/${f.id}`, "a", {
			version: f.version,
			interactive: true,
		});
		const copy = await call("POST", `/forms/${f.id}/duplicate`, "a");
		expect(copy.status).toBe(201);
		expect(copy.data.interactive).toBe(true);
	});
});
