import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { transports } from "winston";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { FormsService } from "@/modules/forms/forms.service";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import { logger } from "@/utils/logger";

/**
 * @info - Hive Forms over HTTP against the real database: guards and ownership, the version lock,
 * the public door (404 parity, idempotency, honeypot, closed, full), the atomic response cap, the
 * live-edit rule, response deletion, the CSV formula guard and the owner email cap.
 */
describe("forms api", () => {
	let app: import("hono").Hono;
	const stamp = Date.now();
	const tokens: Record<string, string> = {};
	const ids: Record<string, number> = {};
	const queued = { add: vi.fn().mockResolvedValue(undefined) };
	let ipCounter = 0;
	const freshIp = () =>
		`10.${stamp % 250}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter++ % 250) + 1}`;

	const sql = async (s: string) => (await getDb().execute(s)).rows as any[];
	const fid = (n: number) => `f${String(n).padStart(11, "0")}`;
	const oid = (n: number) => `o${String(n).padStart(11, "0")}`;

	const call = async (
		method: string,
		path: string,
		who?: string,
		body?: unknown,
		ip?: string,
	) => {
		const res = await app.request(`/api/v1${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				"x-forwarded-for": ip ?? freshIp(),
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

	const def = (fields: any[]) => ({
		sections: [{ id: "s00000000001", title: "One", fields }],
	});
	const textField = (n: number, extra: any = {}) => ({
		id: fid(n),
		type: "short_text",
		label: `Q${n}`,
		required: false,
		...extra,
	});

	/** @info - A published form with the given fields, returning its id, slug and version. */
	const makeForm = async (fields: any[], who = "a") => {
		const created = await call("POST", "/forms", who, { title: "Test form" });
		const id = created.data.id as number;
		const patched = await call("PATCH", `/forms/${id}`, who, {
			version: created.data.version,
			definition: def(fields),
		});
		await call("POST", `/forms/${id}/publish`, who);
		return {
			id,
			slug: created.data.slug as string,
			version: patched.data.version as number,
		};
	};

	const submit = (
		slug: string,
		answers: any,
		version: number,
		key?: string,
		ip?: string,
		extra: any = {},
	) =>
		call(
			"POST",
			`/forms/public/${slug}/responses`,
			undefined,
			{
				version,
				answers,
				idempotencyKey: key ?? crypto.randomUUID(),
				...extra,
			},
			ip,
		);

	const rows = async (id: number) =>
		Number(
			(
				await sql(
					`SELECT count(*)::int AS n FROM form_responses WHERE form_id = ${id}`,
				)
			)[0].n,
		);

	const cleanup = async () => {
		await sql(
			`DELETE FROM forms WHERE owner_id IN (SELECT id FROM users WHERE email LIKE 'forms.${stamp}%')`,
		);
		await sql(
			`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'forms.${stamp}%')`,
		);
		await sql(`DELETE FROM users WHERE email LIKE 'forms.${stamp}%'`);
	};

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		vi.spyOn(EmailQueueService.getInstance(), "add").mockImplementation(
			queued.add,
		);
		const { testApp } = await import("./setup");
		app = testApp;
		const jwt = JwtService.getInstance();
		const cache = CacheService.getInstance();
		for (const [short, role] of [
			["a", "instructor"],
			["b", "instructor"],
			["s", "student"],
		] as const) {
			const [row] = await sql(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${short}', 'Forms', 'forms.${stamp}.${short}@hive.test', true) RETURNING id`,
			);
			ids[short] = Number(row.id);
			await sql(
				`INSERT INTO user_roles (user_id, role) VALUES (${ids[short]}, '${role}')`,
			);
			const key = `auth:forms-${stamp}-${short}`;
			await cache.set(key, {
				id: ids[short],
				email: `forms.${stamp}.${short}@hive.test`,
				firstName: "Forms",
				roles: [role],
				isAuthenticated: true,
			});
			tokens[short] = jwt.generateToken(key);
		}
	});

	afterAll(cleanup);

	/* @info - Instructor "a" makes many forms across the file; the 20-form cap would make tests
	 * depend on their order, so every test starts with a's forms soft-deleted. The cap test uses "b". */
	beforeEach(() =>
		sql(
			`UPDATE forms SET deleted_at = now() WHERE owner_id = ${ids.a} AND deleted_at IS NULL`,
		),
	);

	describe("guards and ownership", () => {
		it("refuses no token and a student", async () => {
			expect(
				(await call("POST", "/forms", undefined, { title: "x" })).status,
			).toBe(401);
			expect((await call("POST", "/forms", "s", { title: "x" })).status).toBe(
				403,
			);
		});

		it("hides a form from another instructor behind a 404 on every route", async () => {
			const { id } = await makeForm([textField(1)]);
			const probes: [string, string, unknown?][] = [
				["GET", `/forms/${id}`],
				["PATCH", `/forms/${id}`, { version: 1, title: "x" }],
				["DELETE", `/forms/${id}`],
				["POST", `/forms/${id}/publish`],
				["POST", `/forms/${id}/unpublish`],
				["POST", `/forms/${id}/duplicate`],
				["GET", `/forms/${id}/responses`],
				["GET", `/forms/${id}/summary`],
				["GET", `/forms/${id}/export`],
				["DELETE", `/forms/${id}/responses`],
				["DELETE", `/forms/${id}/responses/1`],
			];
			for (const [m, p, b] of probes)
				expect((await call(m, p, "b", b)).status, `${m} ${p}`).toBe(404);
		});

		it("rejects a bad create body with a field error", async () => {
			expect((await call("POST", "/forms", "a", { title: "" })).status).toBe(
				400,
			);
		});
	});

	describe("version lock and publishing", () => {
		it("raises the version on every PATCH and answers 409 on a stale one", async () => {
			const created = await call("POST", "/forms", "a", { title: "Lock" });
			const id = created.data.id;
			const one = await call("PATCH", `/forms/${id}`, "a", {
				version: 1,
				title: "A",
			});
			expect(one.data.version).toBe(2);
			const stale = await call("PATCH", `/forms/${id}`, "a", {
				version: 1,
				title: "B",
			});
			expect(stale.status).toBe(409);
			expect((await call("GET", `/forms/${id}`, "a")).data.title).toBe("A");
		});

		it("two PATCHes that both read the same version cannot both win", async () => {
			const created = await call("POST", "/forms", "a", { title: "Race" });
			const id = created.data.id;
			const results = await Promise.all(
				[1, 2, 3].map((n) =>
					call("PATCH", `/forms/${id}`, "a", { version: 1, title: `T${n}` }),
				),
			);
			expect(results.filter((r) => r.status === 200)).toHaveLength(1);
			expect(results.filter((r) => r.status === 409)).toHaveLength(2);
		});

		it("publishes and unpublishes without touching the version, and refuses an empty form", async () => {
			const created = await call("POST", "/forms", "a", { title: "Pub" });
			const id = created.data.id;
			expect((await call("POST", `/forms/${id}/publish`, "a")).status).toBe(
				400,
			);
			const p = await call("PATCH", `/forms/${id}`, "a", {
				version: 1,
				definition: def([textField(1)]),
			});
			const pub = await call("POST", `/forms/${id}/publish`, "a");
			expect(pub.data.version).toBe(p.data.version);
			const un = await call("POST", `/forms/${id}/unpublish`, "a");
			expect(un.data.status).toBe("draft");
			expect(un.data.version).toBe(p.data.version);
		});

		it("caps instructors at 20 forms, duplicates included", async () => {
			const before = (await call("GET", "/forms", "b")).data.length;
			for (let i = before; i < 19; i++)
				await call("POST", "/forms", "b", { title: `F${i}` });
			expect((await call("POST", "/forms", "b", { title: "n20" })).status).toBe(
				201,
			);
			expect((await call("POST", "/forms", "b", { title: "n21" })).status).toBe(
				409,
			);
			const first = (await call("GET", "/forms", "b")).data[0].id;
			expect(
				(await call("POST", `/forms/${first}/duplicate`, "b")).status,
			).toBe(409);
		});
	});

	describe("public door", () => {
		it("answers the identical 404 for a draft and an unknown slug, and 404 after delete", async () => {
			const created = await call("POST", "/forms", "a", { title: "Draft" });
			const draft = await call("GET", `/forms/public/${created.data.slug}`);
			const unknown = await call("GET", "/forms/public/zzzzzzzzzz");
			expect(draft.status).toBe(404);
			expect(draft.json.error).toEqual(unknown.json.error);
			const { id, slug } = await makeForm([textField(1)]);
			expect((await call("GET", `/forms/public/${slug}`)).data.state).toBe(
				"open",
			);
			await call("DELETE", `/forms/${id}`, "a");
			expect((await call("GET", `/forms/public/${slug}`)).status).toBe(404);
		});

		it("serves archived fields and options to nobody", async () => {
			const { id, slug, version } = await makeForm([
				textField(1),
				textField(2),
				{
					id: fid(3),
					type: "multiple_choice",
					label: "Pick",
					required: false,
					options: [
						{ id: oid(1), label: "A" },
						{ id: oid(2), label: "B" },
					],
				},
			]);
			await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([
					textField(1),
					{
						id: fid(3),
						type: "multiple_choice",
						label: "Pick",
						required: false,
						options: [{ id: oid(1), label: "A" }],
					},
				]),
			});
			const pub = (await call("GET", `/forms/public/${slug}`)).data.definition;
			const fields = pub.sections[0].fields;
			expect(fields.map((f: any) => f.id)).toEqual([fid(1), fid(3)]);
			expect(fields[1].options.map((o: any) => o.id)).toEqual([oid(1)]);
			expect(JSON.stringify(pub)).not.toContain("archivedFields");
		});

		it("stores a valid submit and names the bad field on an invalid one", async () => {
			const { id, slug, version } = await makeForm([
				textField(1, { required: true }),
			]);
			const bad = await submit(slug, {}, version);
			expect(bad.status).toBe(400);
			expect(bad.json.error[fid(1)]).toBeDefined();
			const ok = await submit(slug, { [fid(1)]: "hello" }, version);
			expect(ok.status).toBe(201);
			expect(await rows(id)).toBe(1);
		});

		it("stores one row for a repeated key and for three simultaneous identical submits", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			const k1 = `same-key-aaaaaaaa-${stamp}-padding-x`;
			expect((await submit(slug, { [fid(1)]: "x" }, version, k1)).status).toBe(
				201,
			);
			expect((await submit(slug, { [fid(1)]: "x" }, version, k1)).status).toBe(
				201,
			);
			expect(await rows(id)).toBe(1);
			const k2 = `same-key-bbbbbbbb-${stamp}-padding-x`;
			const rs = await Promise.all(
				[1, 2, 3].map(() => submit(slug, { [fid(1)]: "y" }, version, k2)),
			);
			expect(rs.every((r) => r.status === 201)).toBe(true);
			expect(await rows(id)).toBe(2);
			expect(
				Number(
					(await sql(`SELECT response_count FROM forms WHERE id = ${id}`))[0]
						.response_count,
				),
			).toBe(2);
		});

		it("stores nothing for a filled honeypot but still answers success", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			const r = await submit(
				slug,
				{ [fid(1)]: "x" },
				version,
				undefined,
				undefined,
				{ hv_ref_x7: "bot" },
			);
			expect(r.status).toBe(201);
			expect(await rows(id)).toBe(0);
		});

		it("answers 410 for a closed form and shows the state first", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			await sql(
				`UPDATE forms SET closes_at = now() - interval '1 minute' WHERE id = ${id}`,
			);
			expect((await call("GET", `/forms/public/${slug}`)).data.state).toBe(
				"closed",
			);
			expect((await submit(slug, { [fid(1)]: "x" }, version)).status).toBe(410);
			expect(await rows(id)).toBe(0);
		});

		it("never goes past 2,000 responses when two submits race at 1,999", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			await sql(`UPDATE forms SET response_count = 1999 WHERE id = ${id}`);
			expect((await call("GET", `/forms/public/${slug}`)).data.state).toBe(
				"open",
			);
			const rs = await Promise.all(
				[1, 2].map(() => submit(slug, { [fid(1)]: "x" }, version)),
			);
			expect(rs.map((r) => r.status).sort()).toEqual([201, 410]);
			expect(
				Number(
					(await sql(`SELECT response_count FROM forms WHERE id = ${id}`))[0]
						.response_count,
				),
			).toBe(2000);
			expect(await rows(id)).toBe(1);
			expect((await call("GET", `/forms/public/${slug}`)).data.state).toBe(
				"full",
			);
		});

		it("lets thirty submits from one classroom address through and stops at the limit", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			const ip = freshIp();
			for (let i = 0; i < 30; i++)
				expect(
					(await submit(slug, { [fid(1)]: "x" }, version, undefined, ip))
						.status,
				).toBe(201);
			for (let i = 30; i < 100; i++)
				await submit(slug, { [fid(1)]: "x" }, version, undefined, ip);
			expect(
				(await submit(slug, { [fid(1)]: "x" }, version, undefined, ip)).status,
			).toBe(429);
			expect(await rows(id)).toBe(100);
		}, 60_000);
	});

	describe("editing while people fill", () => {
		it("accepts a submit made against an older version after a required field was added", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([textField(1), textField(2, { required: true })]),
			});
			const old = await submit(slug, { [fid(1)]: "x" }, version);
			expect(old.status).toBe(201);
			const now = (await call("GET", `/forms/${id}`, "a")).data.version;
			expect((await submit(slug, { [fid(1)]: "x" }, now)).status).toBe(400);
		});

		it("keeps old answers when a question is renamed or removed, and refuses a shape-changing type change (D6)", async () => {
			const { id, slug, version } = await makeForm([
				textField(1),
				textField(2),
			]);
			await submit(slug, { [fid(1)]: "one", [fid(2)]: "two" }, version);
			const v = (await call("GET", `/forms/${id}`, "a")).data.version;
			const renamed = await call("PATCH", `/forms/${id}`, "a", {
				version: v,
				definition: def([{ ...textField(1), label: "Renamed" }, textField(2)]),
			});
			expect(renamed.status).toBe(200);
			const locked = await call("PATCH", `/forms/${id}`, "a", {
				version: renamed.data.version,
				definition: def([{ ...textField(1), type: "date" }, textField(2)]),
			});
			expect(locked.status).toBe(409);
			const removed = await call("PATCH", `/forms/${id}`, "a", {
				version: renamed.data.version,
				definition: def([textField(1)]),
			});
			expect(
				removed.data.definition.archivedFields.map((f: any) => f.id),
			).toEqual([fid(2)]);
			const resp = (await call("GET", `/forms/${id}/responses`, "a")).data;
			expect(resp.items[0].answers[fid(2)]).toBe("two");
			const summary = (await call("GET", `/forms/${id}/summary`, "a")).data;
			expect(summary.fields.find((f: any) => f.id === fid(2)).archived).toBe(
				true,
			);
			const back = await call("PATCH", `/forms/${id}`, "a", {
				version: removed.data.version,
				definition: def([textField(1), textField(2)]),
			});
			expect(back.status).toBe(400);
		});

		it("keeps answers to an archived option visible and labelled", async () => {
			const choice = (opts: any[]) => ({
				id: fid(1),
				type: "multiple_choice",
				label: "Pick",
				required: false,
				options: opts,
			});
			const { id, slug, version } = await makeForm([
				choice([
					{ id: oid(1), label: "A" },
					{ id: oid(2), label: "B" },
				]),
			]);
			await submit(slug, { [fid(1)]: { id: oid(2) } }, version);
			const v = (await call("GET", `/forms/${id}`, "a")).data.version;
			await call("PATCH", `/forms/${id}`, "a", {
				version: v,
				definition: def([choice([{ id: oid(1), label: "A" }])]),
			});
			const summary = (await call("GET", `/forms/${id}/summary`, "a")).data;
			const opt = summary.fields[0].options.find((o: any) => o.id === oid(2));
			expect(opt).toMatchObject({ archived: true, count: 1, label: "B" });
			const csv = (await call("GET", `/forms/${id}/export`, "a")).text;
			expect(csv).toContain("B (removed)");
		});

		it("downloads as the form title, hyphenated, not the slug", async () => {
			const { id, slug } = await makeForm([textField(1)]);
			const res = await app.request(`/api/v1/forms/${id}/export`, {
				headers: {
					Authorization: `Bearer ${tokens.a}`,
					"x-forwarded-for": freshIp(),
				},
			});
			const disposition = res.headers.get("content-disposition") ?? "";
			expect(disposition).toContain('filename="Test-form-responses.csv"');
			expect(disposition).not.toContain(slug);
		});
	});

	describe("responses", () => {
		it("deletes one response and then all, keeping the count honest", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			for (let i = 0; i < 3; i++)
				await submit(slug, { [fid(1)]: `r${i}` }, version);
			const list = (await call("GET", `/forms/${id}/responses`, "a")).data;
			expect(list.total).toBe(3);
			expect(
				(
					await call(
						"DELETE",
						`/forms/${id}/responses/${list.items[0].id}`,
						"a",
					)
				).status,
			).toBe(200);
			expect((await call("GET", `/forms/${id}`, "a")).data.responseCount).toBe(
				2,
			);
			expect((await call("DELETE", `/forms/${id}/responses`, "a")).status).toBe(
				200,
			);
			const form = (await call("GET", `/forms/${id}`, "a")).data;
			expect(form.responseCount).toBe(0);
			expect(form.lastResponseAt).toBeNull();
			expect(await rows(id)).toBe(0);
		});

		it("prefixes a CSV cell that would run as a formula and keeps HTML as plain text", async () => {
			const { id, slug, version } = await makeForm([
				textField(1),
				textField(2),
			]);
			await submit(
				slug,
				{ [fid(1)]: "=1+1", [fid(2)]: "<img src=x onerror=alert(1)>hi" },
				version,
			);
			const csv = (await call("GET", `/forms/${id}/export`, "a")).text;
			expect(csv).toContain(`"'=1+1"`);
			expect(csv).not.toContain("<img");
			const stored = (await call("GET", `/forms/${id}/responses`, "a")).data
				.items[0].answers[fid(2)];
			expect(stored).toBe("hi");
		});
	});

	describe("owner email", () => {
		it("sends one per response up to ten an hour, then one notice, and never an answer", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			queued.add.mockClear();
			for (let i = 0; i < 13; i++)
				await submit(slug, { [fid(1)]: `secret-answer-${i}` }, version);
			await vi.waitFor(() => expect(queued.add.mock.calls.length).toBe(11), {
				timeout: 5000,
			});
			const jobs = queued.add.mock.calls.map((c) => c[1]);
			expect(jobs.filter((j) => j.locals.burst)).toHaveLength(1);
			const keys = jobs.map((j) => j.idempotencyKey);
			expect(new Set(keys).size).toBe(11);
			expect(JSON.stringify(jobs)).not.toContain("secret-answer");
			expect(jobs[0].message.to).toBe(`forms.${stamp}.a@hive.test`);
			expect(jobs[0].locals.responsesUrl).toContain(`/dashboard/forms/${id}`);
		});

		it("sends nothing when the owner turned notices off", async () => {
			const { id, slug } = await makeForm([textField(1)]);
			const v = (await call("GET", `/forms/${id}`, "a")).data.version;
			await call("PATCH", `/forms/${id}`, "a", {
				version: v,
				notifyOwner: false,
			});
			queued.add.mockClear();
			await submit(slug, { [fid(1)]: "x" }, v + 1);
			await new Promise((r) => setTimeout(r, 300));
			expect(queued.add).not.toHaveBeenCalled();
		});
	});

	describe("changing questions that have answers (D6 revised)", () => {
		const choice = (n: number, type = "multiple_choice") => ({
			id: fid(n),
			type,
			label: `Choice ${n}`,
			required: false,
			options: [
				{ id: oid(1), label: "A" },
				{ id: oid(2), label: "B" },
			],
			allowOther: false,
		});

		it("AC33: multiple choice to dropdown keeps every old answer in the same column", async () => {
			const { id, slug, version } = await makeForm([choice(1)]);
			await submit(slug, { [fid(1)]: { id: oid(2) } }, version);
			const res = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([choice(1, "dropdown")]),
			});
			expect(res.status).toBe(200);
			expect(res.data.definition.archivedFields).toEqual([]);
			const items = (await call("GET", `/forms/${id}/responses`, "a")).data
				.items;
			expect(items[0].answers[fid(1)]).toEqual({ id: oid(2) });
			const csv = (await call("GET", `/forms/${id}/export`, "a")).text;
			expect(csv.split("\n")[1]).toMatch(/,"?B"?$/);
		});

		it("AC34: a direct PATCH that changes the shape of an answered field answers 409", async () => {
			const { id, slug, version } = await makeForm([choice(1)]);
			await submit(slug, { [fid(1)]: { id: oid(1) } }, version);
			const res = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([choice(1, "checkboxes")]),
			});
			expect(res.status).toBe(409);
		});

		it("AC34: a direct PATCH that changes the range of an answered scale answers 409", async () => {
			const scale = (max: number) => ({
				...textField(1),
				type: "linear_scale",
				scale: { min: 1, max },
			});
			const { id, slug, version } = await makeForm([scale(5)]);
			await submit(slug, { [fid(1)]: 3 }, version);
			const res = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([scale(10)]),
			});
			expect(res.status).toBe(409);
		});

		it("changes an unanswered field in place even when the form has responses", async () => {
			const { id, slug, version } = await makeForm([textField(1), choice(2)]);
			await submit(slug, { [fid(1)]: "only the text" }, version);
			const res = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([textField(1), choice(2, "checkboxes")]),
			});
			expect(res.status).toBe(200);
		});

		it("AC32: archive and replace keeps old answers readable and sends new ones to the new field", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			await submit(slug, { [fid(1)]: "old text" }, version);
			const replaced = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([
					{
						...textField(2),
						type: "linear_scale",
						label: "Q1",
						scale: { min: 1, max: 5 },
					},
				]),
			});
			expect(replaced.status).toBe(200);
			expect(
				replaced.data.definition.archivedFields.map((f: any) => f.id),
			).toEqual([fid(1)]);
			await submit(slug, { [fid(2)]: 4 }, replaced.data.version);
			const csv = (
				await call("GET", `/forms/${id}/export?includeRemoved=true`, "a")
			).text;
			expect(csv).toContain("old text");
			const items = (await call("GET", `/forms/${id}/responses`, "a")).data
				.items;
			expect(items.find((r: any) => r.answers[fid(2)] === 4)).toBeTruthy();
		});
	});

	describe("edit response (D19, D20)", () => {
		const edit = (slug: string, body: unknown, method = "PUT") =>
			call(method, `/forms/public/${slug}/edit`, undefined, body);

		it("AC35, AC36: a submit returns a token that reads and replaces the answers, count unchanged", async () => {
			const { id, slug, version } = await makeForm([
				textField(1),
				textField(2),
			]);
			const sent = await submit(
				slug,
				{ [fid(1)]: "first", [fid(2)]: "keep" },
				version,
			);
			expect(sent.status).toBe(201);
			const token = sent.data.editToken as string;
			expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(new Date(sent.data.editableUntil).getTime()).toBeGreaterThan(
				Date.now() + 6 * 86_400_000,
			);

			const read = await edit(slug, { token }, "POST");
			expect(read.status).toBe(200);
			expect(read.data.answers).toEqual({
				[fid(1)]: "first",
				[fid(2)]: "keep",
			});
			expect(read.data.form.definition.sections[0].fields).toHaveLength(2);

			/* the owner removes question 2: its answer must survive the edit */
			const removed = await call("PATCH", `/forms/${id}`, "a", {
				version,
				definition: def([textField(1)]),
			});
			const saved = await edit(slug, {
				token,
				version: removed.data.version,
				answers: { [fid(1)]: "fixed" },
			});
			expect(saved.status).toBe(200);
			const [row] = await sql(
				`SELECT answers, edited_at FROM form_responses WHERE form_id = ${id}`,
			);
			expect(await rows(id)).toBe(1);
			expect(row.answers).toEqual({ [fid(1)]: "fixed", [fid(2)]: "keep" });
			expect(row.edited_at).not.toBeNull();
			const card = (await call("GET", `/forms/${id}`, "a")).data;
			expect(card.responseCount).toBe(1);
			expect(card.lastResponseAt).toBe(removed.data.lastResponseAt);
		});

		it("validates an edit like a submit", async () => {
			const { slug, version } = await makeForm([
				textField(1, { required: true }),
			]);
			const token = (await submit(slug, { [fid(1)]: "x" }, version)).data
				.editToken;
			const bad = await edit(slug, { token, version, answers: {} });
			expect(bad.status).toBe(400);
			expect(bad.json.error[fid(1)]).toBeTruthy();
		});

		it("AC37: wrong, foreign and expired tokens and an unpublished form answer 404; closed answers 410, on both edit routes", async () => {
			const one = await makeForm([textField(1)]);
			const two = await makeForm([textField(1)]);
			const token = (await submit(one.slug, { [fid(1)]: "x" }, one.version))
				.data.editToken;
			const body = (method: string, t: string) =>
				method === "POST"
					? { token: t }
					: { token: t, version: one.version, answers: { [fid(1)]: "y" } };
			const both = async (slug: string, t: string) => [
				(await edit(slug, body("POST", t), "POST")).status,
				(await edit(slug, body("PUT", t), "PUT")).status,
			];

			expect(await both(one.slug, "x".repeat(43))).toEqual([404, 404]);
			expect(await both(two.slug, token)).toEqual([404, 404]);
			for (const method of ["POST", "PUT"]) {
				const short = await edit(one.slug, body(method, "short"), method);
				expect(short.status).toBe(400);
				expect(short.json.error.token).toBeTruthy();
			}

			await sql(
				`UPDATE forms SET closes_at = now() - interval '1 minute' WHERE id = ${one.id}`,
			);
			expect(await both(one.slug, token)).toEqual([410, 410]);
			await sql(`UPDATE forms SET closes_at = NULL WHERE id = ${one.id}`);

			/* the 7-day window, from both sides of the edge */
			const age = (interval: string) =>
				sql(
					`UPDATE form_responses SET submitted_at = now() - interval '${interval}' WHERE form_id = ${one.id}`,
				);
			await age("6 days 23 hours");
			expect(await both(one.slug, token)).toEqual([200, 200]);
			await age("7 days 1 minute");
			expect(await both(one.slug, token)).toEqual([404, 404]);
			await age("0 seconds");

			await call("POST", `/forms/${one.id}/unpublish`, "a");
			expect(await both(one.slug, token)).toEqual([404, 404]);
		});

		it("returns the same token for a replayed submit, and stores only its hash", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			const a = await submit(
				slug,
				{ [fid(1)]: "x" },
				version,
				`replay-key-${stamp}-0123456789abcdef`,
			);
			const b = await submit(
				slug,
				{ [fid(1)]: "x" },
				version,
				`replay-key-${stamp}-0123456789abcdef`,
			);
			expect(b.data.editToken).toBe(a.data.editToken);
			const [row] = await sql(
				`SELECT edit_token_hash FROM form_responses WHERE form_id = ${id}`,
			);
			expect(row.edit_token_hash).toMatch(/^[0-9a-f]{64}$/);
			expect(row.edit_token_hash).not.toContain(a.data.editToken);
		});

		it("AC38: emails the edit link once to the address in the response", async () => {
			const { slug, version } = await makeForm([
				textField(1, { type: "email", label: "Your email" }),
			]);
			queued.add.mockClear();
			await submit(
				slug,
				{ [fid(1)]: `respondent.${stamp}@example.com` },
				version,
				`mail-key-${stamp}-0123456789abcdefgh`,
			);
			await submit(
				slug,
				{ [fid(1)]: `respondent.${stamp}@example.com` },
				version,
				`mail-key-${stamp}-0123456789abcdefgh`,
			);
			await new Promise((r) => setTimeout(r, 300));
			const sends = queued.add.mock.calls.filter(
				(c) => c[0] === "form-edit-link",
			);
			expect(sends).toHaveLength(1);
			expect(sends[0]![1].message.to).toBe(`respondent.${stamp}@example.com`);
			expect(sends[0]![1].locals.editUrl).toContain(`/f/${slug}/edit#`);
		});
	});

	describe("edit-link email caps and edit rate limit (D20)", () => {
		const redis = () => CacheService.getInstance().redis;
		const day = () => new Date().toISOString().slice(0, 10);
		const hour = () => new Date().toISOString().slice(0, 13);
		const sent = () =>
			queued.add.mock.calls.filter((c) => c[0] === "form-edit-link").length;

		it("skips the email once the address, the form or the owner reaches its cap", async () => {
			const address = `capped.${stamp}@example.com`;
			const hash = createHash("sha256")
				.update(address)
				.digest("hex")
				.slice(0, 32);
			for (const [which, value] of [
				["address", 3],
				["form", 50],
				["owner", 200],
			] as const) {
				const { id, slug, version } = await makeForm([
					textField(1, { type: "email", label: "Your email" }),
				]);
				const key =
					which === "address"
						? `forms:editmail:a:${hash}:${day()}`
						: which === "form"
							? `forms:editmail:f:${id}:${hour()}`
							: `forms:editmail:o:${ids.a}:${day()}`;
				await redis().set(key, String(value), "EX", 120);
				queued.add.mockClear();
				const res = await submit(slug, { [fid(1)]: address }, version);
				expect(res.status).toBe(201);
				expect(res.data.editToken).toBeTruthy();
				await new Promise((r) => setTimeout(r, 200));
				expect(sent()).toBe(0);
				await redis().del(key);
			}
		});

		it("rate limits the edit routes per IP like the submit route", async () => {
			const { slug, version } = await makeForm([textField(1)]);
			const ip = freshIp();
			const token = (
				await submit(slug, { [fid(1)]: "x" }, version, undefined, ip)
			).data.editToken;
			let last = 0;
			for (let i = 0; i < 100; i++)
				last = (
					await call(
						"POST",
						`/forms/public/${slug}/edit`,
						undefined,
						{ token },
						ip,
					)
				).status;
			expect(last).toBe(429);
		});
	});

	describe("delete keeps the card honest (AC39)", () => {
		it("answers 404 to a submit when the form was unpublished while someone filled it", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			const service = FormsService.getInstance() as any;
			const stale = await service.findPublished(slug);
			await call("POST", `/forms/${id}/unpublish`, "a");
			/* the request passed the door before the unpublish landed */
			const spy = vi
				.spyOn(service, "findPublished")
				.mockResolvedValueOnce(stale);
			const res = await submit(slug, { [fid(1)]: "late" }, version);
			spy.mockRestore();
			expect(res.status).toBe(404);
			expect(await rows(id)).toBe(0);
		});

		it("recomputes last_response_at from the rows that remain", async () => {
			const { id, slug, version } = await makeForm([textField(1)]);
			await submit(slug, { [fid(1)]: "older" }, version);
			await sql(
				`UPDATE form_responses SET submitted_at = '2026-01-01T00:00:00Z' WHERE form_id = ${id}`,
			);
			await submit(slug, { [fid(1)]: "newer" }, version);
			const items = (await call("GET", `/forms/${id}/responses`, "a")).data
				.items;
			const newer = items.find((r: any) => r.answers[fid(1)] === "newer");
			await call("DELETE", `/forms/${id}/responses/${newer.id}`, "a");
			const form = (await call("GET", `/forms/${id}`, "a")).data;
			expect(new Date(form.lastResponseAt).toISOString()).toBe(
				"2026-01-01T00:00:00.000Z",
			);
		});
	});

	describe("public routes log no personal data (AC40)", () => {
		beforeEach(() =>
			sql(
				`UPDATE forms SET deleted_at = now() WHERE owner_id = ${ids.a} AND deleted_at IS NULL`,
			),
		);

		it("a submit, an edit read and an edit save leave no name, email or phone in the log", async () => {
			const { slug, version } = await makeForm([
				textField(1, { label: "Name" }),
				textField(2, { type: "email", label: "Email" }),
				textField(3, { type: "phone", label: "Phone" }),
			]);
			const name = "Zainab Okonkwo-Testperson";
			const email = "zainab.private@example.com";
			const phone = "+234 803 555 0199";

			const seen: string[] = [];
			let token = "";
			const grab =
				(orig: (...a: any[]) => any) =>
				(...a: any[]) => {
					seen.push(
						a
							.map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
							.join(" "),
					);
					return orig(...a);
				};
			/* @info - Winston's console transport writes to its own stream, so also listen on the
			 * logger itself: every line any service logs passes through here. */
			const sink = new Writable({
				write(chunk, _enc, done) {
					seen.push(String(chunk));
					done();
				},
			});
			const capture = new transports.Stream({ stream: sink });
			logger.add(capture);
			const spies = [
				vi
					.spyOn(process.stdout, "write")
					.mockImplementation(grab(() => true) as any),
				vi
					.spyOn(process.stderr, "write")
					.mockImplementation(grab(() => true) as any),
				...(["log", "info", "warn", "error", "debug"] as const).map((m) =>
					vi.spyOn(console, m).mockImplementation(grab(() => undefined)),
				),
			];
			try {
				const sent = await submit(
					slug,
					{ [fid(1)]: name, [fid(2)]: email, [fid(3)]: phone },
					version,
				);
				expect(sent.status).toBe(201);
				token = sent.data.editToken;
				const read = await call(
					"POST",
					`/forms/public/${slug}/edit`,
					undefined,
					{ token },
				);
				expect(read.status).toBe(200);
				const saved = await call(
					"PUT",
					`/forms/public/${slug}/edit`,
					undefined,
					{
						token,
						version,
						answers: {
							[fid(1)]: `${name} II`,
							[fid(2)]: email,
							[fid(3)]: phone,
						},
					},
				);
				expect(saved.status).toBe(200);
				const bad = await submit(
					slug,
					{ [fid(2)]: email, [fid(3)]: 12345 },
					version,
				);
				expect(bad.status).toBe(400);
				/* a body Zod refuses, still carrying personal data: the quiet validator's failure branch */
				const refused = await call(
					"POST",
					`/forms/public/${slug}/responses`,
					undefined,
					{
						version,
						answers: { [fid(1)]: name, [fid(2)]: email, [fid(3)]: phone },
						idempotencyKey: "x",
					},
				);
				expect(refused.status).toBe(400);
				await new Promise((r) => setTimeout(r, 200));
			} finally {
				for (const sp of spies) sp.mockRestore();
				logger.remove(capture);
			}
			const log = seen.join("\n");
			for (const secret of [
				name,
				email,
				phone,
				"Okonkwo",
				"zainab.private",
				token,
			])
				expect(log).not.toContain(secret);
			/* the capture works: the one-line outcomes are there, values are not */
			expect(log).toMatch(/form submit: form=\d+ fields=3 outcome=created/);
			expect(log).toMatch(/form edit-save: form=\d+ fields=3 outcome=saved/);
			expect(log).toMatch(/form edit-read: form=\d+ fields=3 outcome=ok/);
			expect(log).toMatch(/form submit: form=\d+ fields=\d+ outcome=invalid/);
			expect(log).toMatch(/Invalid body: idempotencyKey:too_small/);
		});
	});
});
