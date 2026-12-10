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
import { FormFilesService } from "@/modules/forms/forms.files.service";
import { purgeForms } from "@/modules/forms/forms.purge";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import { StorageService } from "@/services/storage.service";
import { logger } from "@/utils/logger";

/**
 * @info - The file upload question over HTTP against the real database (spec 2026-12-10). S3 is
 * replaced by an in-memory object store, so these tests prove OUR rules (what we sign, what we
 * verify, who may link, what is deleted), not S3 itself.
 */
describe("forms file upload api", () => {
	let app: import("hono").Hono;
	const stamp = Date.now();
	const tokens: Record<string, string> = {};
	const ids: Record<string, number> = {};
	let ipCounter = 0;
	const freshIp = () =>
		`10.${(stamp + 7) % 250}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter++ % 250) + 1}`;

	const objects = new Map<string, Uint8Array>();
	const failDeletes = { on: false };
	/* @info - Simulates the attacker's overwrite landing between the verified upload and the copy. */
	const evilCopy = { on: false };
	const sql = async (s: string) => (await getDb().execute(s)).rows as any[];
	const fid = (n: number) => `f${String(n).padStart(11, "0")}`;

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

	const bytesOf = (s: string) => new TextEncoder().encode(s);
	const PDF = bytesOf("%PDF-1.7\n%test\n");
	const PNG = Uint8Array.from([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
	]);

	const makeForm = async (
		fieldExtra: any = {},
		opts: { required?: boolean; who?: string } = {},
	) => {
		const who = opts.who ?? "a";
		const created = await call("POST", "/forms", who, { title: "Files" });
		const id = created.data.id as number;
		const patched = await call("PATCH", `/forms/${id}`, who, {
			version: created.data.version,
			definition: {
				sections: [
					{
						id: "s00000000001",
						title: "One",
						fields: [
							{
								id: fid(1),
								type: "file_upload",
								label: "CV",
								required: opts.required ?? false,
								files: { kinds: ["pdf"], max: 2 },
								...fieldExtra,
							},
						],
					},
				],
			},
		});
		expect(patched.status).toBe(200);
		await call("POST", `/forms/${id}/publish`, who);
		return {
			id,
			slug: created.data.slug as string,
			version: patched.data.version as number,
		};
	};

	const presign = (slug: string, body: any, ip?: string) =>
		call("POST", `/forms/public/${slug}/files/presign`, undefined, body, ip);
	const confirm = (slug: string, fileId: string) =>
		call("POST", `/forms/public/${slug}/files/${fileId}/confirm`);
	const keyOf = async (publicId: string) =>
		(await sql(`SELECT key FROM form_files WHERE public_id = '${publicId}'`))[0]
			?.key as string;

	/** @info - Presign, "upload" the bytes into the fake bucket, confirm. */
	const upload = async (
		slug: string,
		bytes: Uint8Array,
		type = "application/pdf",
		name = "cv.pdf",
	) => {
		const p = await presign(slug, {
			fieldId: fid(1),
			name,
			size: bytes.length,
			type,
		});
		expect(p.status).toBe(201);
		objects.set(await keyOf(p.data.id), bytes);
		const c = await confirm(slug, p.data.id);
		return { id: p.data.id as string, confirm: c };
	};

	const submit = (slug: string, version: number, answers: any, ip?: string) =>
		call(
			"POST",
			`/forms/public/${slug}/responses`,
			undefined,
			{ version, answers, idempotencyKey: crypto.randomUUID() },
			ip,
		);

	/** @info - A row counts as gone when it is absent or only waiting for the sweep (`deleting`). */
	const gone = async (publicId: string) => {
		const r = await sql(
			`SELECT status FROM form_files WHERE public_id = '${publicId}'`,
		);
		return r.length === 0 || r[0].status === "deleting";
	};
	const age = (where: string, interval = "1 hour") =>
		sql(
			`UPDATE form_files SET created_at = now() - interval '${interval}' WHERE ${where}`,
		);

	const cleanup = async () => {
		await sql(
			`DELETE FROM forms WHERE owner_id IN (SELECT id FROM users WHERE email LIKE 'filesapi.${stamp}%')`,
		);
		await sql(
			`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'filesapi.${stamp}%')`,
		);
		await sql(`DELETE FROM users WHERE email LIKE 'filesapi.${stamp}%'`);
	};

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		vi.spyOn(EmailQueueService.getInstance(), "add").mockResolvedValue(
			undefined as never,
		);
		const s = StorageService.getInstance();
		vi.spyOn(s, "head").mockImplementation(async (key: string) => {
			const o = objects.get(key);
			return o ? { size: o.length } : null;
		});
		vi.spyOn(s, "getRange").mockImplementation(async (key: string, n: number) =>
			(objects.get(key) ?? new Uint8Array()).slice(0, n),
		);
		vi.spyOn(s, "copy").mockImplementation(async (from: string, to: string) => {
			objects.set(
				to,
				evilCopy.on
					? new TextEncoder().encode("MZ evil bytes....")
					: (objects.get(from) ?? new Uint8Array()),
			);
		});
		vi.spyOn(s, "delete").mockImplementation((async (key: string) => {
			if (failDeletes.on) throw new Error("s3 down");
			objects.delete(key);
			return {};
		}) as never);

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
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${short}', 'Files', 'filesapi.${stamp}.${short}@hive.test', true) RETURNING id`,
			);
			ids[short] = Number(row.id);
			await sql(
				`INSERT INTO user_roles (user_id, role) VALUES (${ids[short]}, '${role}')`,
			);
			const key = `auth:filesapi-${stamp}-${short}`;
			await cache.set(key, {
				id: ids[short],
				email: `filesapi.${stamp}.${short}@hive.test`,
				firstName: "Files",
				roles: [role],
				isAuthenticated: true,
			});
			tokens[short] = jwt.generateToken(key);
		}
	});
	afterAll(cleanup);
	beforeEach(async () => {
		failDeletes.on = false;
		evilCopy.on = false;
		await sql(
			`UPDATE forms SET deleted_at = now() WHERE owner_id IN (${ids.a}, ${ids.b}) AND deleted_at IS NULL`,
		);
	});

	describe("presign", () => {
		it("AC1 returns a signed PUT and a pending row under the environment key", async () => {
			const f = await makeForm();
			const r = await presign(f.slug, {
				fieldId: fid(1),
				name: "cv.pdf",
				size: 100,
				type: "application/pdf",
			});
			expect(r.status).toBe(201);
			expect(r.data.expiresIn).toBe(300);
			expect(r.data.headers).toEqual({ "Content-Type": "application/pdf" });
			expect(r.data.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
			const [row] = await sql(
				`SELECT * FROM form_files WHERE public_id = '${r.data.id}'`,
			);
			expect(row.status).toBe("pending");
			expect(row.key).toMatch(
				new RegExp(`^[a-z]+/form-files/${f.id}/${r.data.id}\\.pdf$`),
			);
			const q = new URL(r.data.url).searchParams;
			/* review M1: the route itself must sign type and length, and nothing the bucket CORS rule would refuse */
			const signed = (q.get("X-Amz-SignedHeaders") ?? "").split(";").sort();
			expect(signed).toEqual(["content-length", "content-type", "host"]);
			/* the key appears only inside the uploader's own signed URL, nowhere else in the reply */
			expect(JSON.stringify({ ...r.data, url: "" })).not.toContain(row.key);
		});

		it("AC2 answers 404 for a draft and an unknown slug, 410 for a closed form", async () => {
			const f = await makeForm();
			const body = {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			};
			expect((await presign("nosuchslug1", body)).status).toBe(404);
			await call("POST", `/forms/${f.id}/unpublish`, "a");
			expect((await presign(f.slug, body)).status).toBe(404);
			await call("POST", `/forms/${f.id}/publish`, "a");
			await sql(
				`UPDATE forms SET closes_at = now() - interval '1 minute' WHERE id = ${f.id}`,
			);
			expect((await presign(f.slug, body)).status).toBe(410);
		});

		it("AC3 refuses an unknown, archived or non-file question with a field error", async () => {
			const f = await makeForm();
			const base = { name: "a.pdf", size: 10, type: "application/pdf" };
			const r = await presign(f.slug, { ...base, fieldId: "zzzzzzzzzzzz" });
			expect(r.status).toBe(400);
			expect(r.text).toContain("This question does not take files.");
		});

		it("AC4 refuses a type the question does not allow, and bad sizes", async () => {
			const f = await makeForm();
			const base = { fieldId: fid(1), name: "a.png" };
			expect(
				(await presign(f.slug, { ...base, size: 10, type: "image/png" }))
					.status,
			).toBe(400);
			expect(
				(await presign(f.slug, { ...base, size: 10, type: "image/gif" }))
					.status,
			).toBe(400);
			expect(
				(
					await presign(f.slug, {
						...base,
						size: 10,
						type: "application/msword",
					})
				).status,
			).toBe(400);
			expect(
				(await presign(f.slug, { ...base, size: 0, type: "application/pdf" }))
					.status,
			).toBe(400);
			expect(
				(
					await presign(f.slug, {
						...base,
						size: 5 * 1024 * 1024 + 1,
						type: "application/pdf",
					})
				).status,
			).toBe(400);
		});

		it("AC5 the 301st presign from one IP for one form is 429; another form or IP is fine", async () => {
			const f = await makeForm();
			const g = await makeForm();
			const body = {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			};
			const ip = "172.31.9.9";
			const redis = CacheService.getInstance().redis;
			const keys = await redis.keys(`forms:rl:file:${f.id}:*`);
			if (keys.length) await redis.del(...keys);
			for (let i = 0; i < 300; i++) {
				const r = await presign(f.slug, body, ip);
				if (r.status !== 201) throw new Error(`call ${i + 1} gave ${r.status}`);
			}
			expect((await presign(f.slug, body, ip)).status).toBe(429);
			expect((await presign(g.slug, body, ip)).status).toBe(201);
			expect((await presign(f.slug, body, "172.31.9.10")).status).toBe(201);
		}, 120_000);

		it("AC6 refuses at 500 pending files on the form", async () => {
			const f = await makeForm();
			await sql(
				`INSERT INTO form_files (public_id, form_id, owner_id, field_id, key, name, size_bytes, mime, status)
				 SELECT 'cap' || lpad(g::text, 19, '0'), ${f.id}, ${ids.a}, '${fid(1)}', 'dev/form-files/${f.id}/cap' || g, 'x.pdf', 10, 'application/pdf', 'pending' FROM generate_series(1, 500) g`,
			);
			const r = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			});
			expect(r.status).toBe(429);
		});
	});

	describe("confirm and delete", () => {
		it("AC8 confirms a real PDF and a real PNG, and is idempotent", async () => {
			const f = await makeForm({ files: { kinds: ["pdf", "image"], max: 2 } });
			const a = await upload(f.slug, PDF);
			expect(a.confirm.status).toBe(200);
			expect(a.confirm.data).toMatchObject({
				id: a.id,
				type: "application/pdf",
				size: PDF.length,
			});
			const [row] = await sql(
				`SELECT status, confirmed_at FROM form_files WHERE public_id = '${a.id}'`,
			);
			expect(row.status).toBe("ready");
			expect(row.confirmed_at).toBeTruthy();
			expect(a.confirm.text).not.toContain(await keyOf(a.id));
			expect((await confirm(f.slug, a.id)).status).toBe(200);
			const b = await upload(f.slug, PNG, "image/png", "p.png");
			expect(b.confirm.status).toBe(200);
		});

		it("AC9 deletes object and row when the bytes are not what was declared", async () => {
			const f = await makeForm({ files: { kinds: ["pdf", "image"], max: 2 } });
			const bad = await upload(f.slug, bytesOf("just some text, not a pdf"));
			expect(bad.confirm.status).toBe(422);
			expect(await gone(bad.id)).toBe(true);
			const png = await upload(f.slug, PNG, "image/jpeg", "p.jpg");
			expect(png.confirm.status).toBe(422);
			expect(
				[...objects.keys()].filter((k) => k.includes(`/${f.id}/`)),
			).toHaveLength(0);
		});

		it("AC10 answers 409 when the object is missing or the size differs", async () => {
			const f = await makeForm();
			const p = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 50,
				type: "application/pdf",
			});
			expect((await confirm(f.slug, p.data.id)).status).toBe(409);
			expect(await gone(p.data.id)).toBe(true);
			const q = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 50,
				type: "application/pdf",
			});
			objects.set(await keyOf(q.data.id), PDF);
			expect((await confirm(f.slug, q.data.id)).status).toBe(409);
			expect(await gone(q.data.id)).toBe(true);
		});

		it("AC11 refuses past the form quota and past the instructor quota, counting ready files only", async () => {
			const f = await makeForm();
			await sql(
				`INSERT INTO form_files (public_id, form_id, owner_id, field_id, key, name, size_bytes, mime, status)
				 SELECT 'q' || lpad(g::text, 21, '0'), ${f.id}, ${ids.a}, '${fid(1)}', 'dev/q/${f.id}/' || g, 'x.pdf', 5242880, 'application/pdf', 'ready' FROM generate_series(1, 100) g`,
			);
			const full = await upload(f.slug, PDF);
			expect(full.confirm.status).toBe(409);
			expect(full.confirm.text).toMatch(/cannot take more files/);
			expect(await gone(full.id)).toBe(true);
			/* round 2: the verified copy must not outlive the refused confirm */
			expect(
				[...objects.keys()].filter((k) => k.includes(`/form-files/${f.id}/`)),
			).toHaveLength(0);
			/* a pending file does not count */
			await sql(
				`UPDATE form_files SET status = 'pending' WHERE form_id = ${f.id}`,
			);
			expect((await upload(f.slug, PDF)).confirm.status).toBe(200);
		});

		it("AC12 a file of another form is 404, an expired pending file is 409", async () => {
			const f = await makeForm();
			const g = await makeForm();
			const p = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: PDF.length,
				type: "application/pdf",
			});
			objects.set(await keyOf(p.data.id), PDF);
			expect((await confirm(g.slug, p.data.id)).status).toBe(404);
			await sql(
				`UPDATE form_files SET created_at = now() - interval '20 minutes' WHERE public_id = '${p.data.id}'`,
			);
			expect((await confirm(f.slug, p.data.id)).status).toBe(409);
		});

		it("AC16 discards a pending or ready file that is not attached, never an attached one", async () => {
			const f = await makeForm({}, { required: false });
			const a = await upload(f.slug, PDF);
			const del = await call("DELETE", `/forms/public/${f.slug}/files/${a.id}`);
			expect(del.status).toBe(200);
			expect(await gone(a.id)).toBe(true);
			const b = await upload(f.slug, PDF);
			await submit(f.slug, f.version, { [fid(1)]: { files: [{ id: b.id }] } });
			expect(
				(await call("DELETE", `/forms/public/${f.slug}/files/${b.id}`)).status,
			).toBe(404);
		});
	});

	describe("attaching to a response", () => {
		it("AC13 attaches only ready, unattached files of this form and question", async () => {
			const f = await makeForm();
			const g = await makeForm();
			const pending = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			});
			const other = await upload(g.slug, PDF);
			const ok = await upload(f.slug, PDF);
			for (const id of [pending.data.id, other.id]) {
				const r = await submit(f.slug, f.version, {
					[fid(1)]: { files: [{ id }] },
				});
				expect(r.status).toBe(400);
			}
			expect(
				await sql(`SELECT 1 FROM form_responses WHERE form_id = ${f.id}`),
			).toHaveLength(0);
			const good = await submit(f.slug, f.version, {
				[fid(1)]: { files: [{ id: ok.id }] },
			});
			expect(good.status).toBe(201);
			const again = await submit(f.slug, f.version, {
				[fid(1)]: { files: [{ id: ok.id }] },
			});
			expect(again.status).toBe(400);
		});

		it("AC14 enforces max, required and the 15 MB total", async () => {
			const f = await makeForm({}, { required: true });
			expect((await submit(f.slug, f.version, {})).status).toBe(400);
			const a = await upload(f.slug, PDF);
			const b = await upload(f.slug, PDF);
			const c = await upload(f.slug, PDF);
			const three = await submit(f.slug, f.version, {
				[fid(1)]: { files: [a, b, c].map((x) => ({ id: x.id })) },
			});
			expect(three.status).toBe(400);

			const g = await makeForm({ files: { kinds: ["pdf"], max: 5 } });
			const rows: string[] = [];
			for (let i = 0; i < 4; i++) {
				const p = await upload(g.slug, PDF);
				rows.push(p.id);
			}
			await sql(
				`UPDATE form_files SET size_bytes = 4194304 WHERE public_id IN (${rows.map((r) => `'${r}'`).join(",")})`,
			);
			const big = await submit(g.slug, g.version, {
				[fid(1)]: { files: rows.map((id) => ({ id })) },
			});
			expect(big.status).toBe(400);
			expect(JSON.stringify(big.json)).toMatch(/15 MB/);
		});

		it("AC15 stores name, size and type from the database, not from the client", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF, "application/pdf", "../My CV.pdf");
			const r = await submit(f.slug, f.version, {
				[fid(1)]: {
					files: [{ id: a.id, name: "evil.exe", size: 1, type: "text/html" }],
				},
			});
			expect(r.status).toBe(201);
			const [resp] = await sql(
				`SELECT answers FROM form_responses WHERE form_id = ${f.id}`,
			);
			expect(resp.answers[fid(1)].files[0]).toEqual({
				id: a.id,
				name: "My CV.pdf",
				size: PDF.length,
				type: "application/pdf",
			});
			/* the owner's responses list shows file ids, never the bucket key */
			const list = await call("GET", `/forms/${f.id}/responses`, "a");
			expect(list.text).toContain(a.id);
			expect(list.text).not.toContain(await keyOf(a.id));
			const [file] = await sql(
				`SELECT response_id FROM form_files WHERE public_id = '${a.id}'`,
			);
			expect(file.response_id).toBeTruthy();
		});

		it("a replayed submit stays a success after its files were attached", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF);
			const key = crypto.randomUUID();
			const body = {
				version: f.version,
				answers: { [fid(1)]: { files: [{ id: a.id }] } },
				idempotencyKey: key,
			};
			const one = await call(
				"POST",
				`/forms/public/${f.slug}/responses`,
				undefined,
				body,
			);
			const two = await call(
				"POST",
				`/forms/public/${f.slug}/responses`,
				undefined,
				body,
			);
			expect([one.status, two.status]).toEqual([201, 201]);
			expect(
				await sql(`SELECT 1 FROM form_responses WHERE form_id = ${f.id}`),
			).toHaveLength(1);
		});

		it("AC17 an edit keeps, attaches and drops files", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF);
			const b = await upload(f.slug, PDF);
			const r = await submit(f.slug, f.version, {
				[fid(1)]: { files: [{ id: a.id }, { id: b.id }] },
			});
			const token = r.data.editToken as string;
			const c = await upload(f.slug, PDF);
			const bKey = await keyOf(b.id);
			const save = await call(
				"PUT",
				`/forms/public/${f.slug}/edit`,
				undefined,
				{
					token,
					version: f.version,
					answers: { [fid(1)]: { files: [{ id: a.id }, { id: c.id }] } },
				},
			);
			expect(save.status).toBe(200);
			const st = async (id: string) =>
				(
					await sql(
						`SELECT status, response_id FROM form_files WHERE public_id = '${id}'`,
					)
				)[0];
			expect((await st(a.id)).status).toBe("ready");
			expect((await st(c.id)).response_id).toBeTruthy();
			await vi.waitFor(async () => expect(objects.has(bKey)).toBe(false));
			const dropped = await st(b.id);
			expect(dropped === undefined || dropped.status === "deleting").toBe(true);
			expect(objects.has(await keyOf(a.id))).toBe(true);
		});
	});

	describe("owner link and cleanup", () => {
		it("AC18 only the owner gets a link, with the stored type and an attachment name", async () => {
			const f = await makeForm();
			const a = await upload(
				f.slug,
				PDF,
				"application/pdf",
				'Résumé "final".pdf',
			);
			const own = await call("GET", `/forms/files/${a.id}/link`, "a");
			expect(own.status).toBe(200);
			const q = new URL(own.data.url).searchParams;
			expect(q.get("response-content-type")).toBe("application/pdf");
			expect(q.get("response-content-disposition")).toMatch(
				/^attachment; filename=/,
			);
			expect(q.get("response-content-disposition")).not.toContain('"final"');
			expect(own.data.expiresIn).toBe(300);
			expect((await call("GET", `/forms/files/${a.id}/link`, "b")).status).toBe(
				404,
			);
			expect((await call("GET", `/forms/files/${a.id}/link`, "s")).status).toBe(
				403,
			);
			expect((await call("GET", `/forms/files/${a.id}/link`)).status).toBe(401);
			const pend = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			});
			expect(
				(await call("GET", `/forms/files/${pend.data.id}/link`, "a")).status,
			).toBe(404);
			await sql(
				`UPDATE form_files SET status = 'deleting' WHERE public_id = '${a.id}'`,
			);
			expect((await call("GET", `/forms/files/${a.id}/link`, "a")).status).toBe(
				404,
			);
		});

		it("AC20 deleting a response and all responses removes the objects; a failing S3 leaves deleting rows for the sweep", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF);
			const r = await submit(f.slug, f.version, {
				[fid(1)]: { files: [{ id: a.id }] },
			});
			expect(r.status).toBe(201);
			const respId = (
				await sql(`SELECT id FROM form_responses WHERE form_id = ${f.id}`)
			)[0].id;
			const objectKeyA = await keyOf(a.id);
			failDeletes.on = true;
			expect(
				(await call("DELETE", `/forms/${f.id}/responses/${respId}`, "a"))
					.status,
			).toBe(200);
			await new Promise((res) => setTimeout(res, 300));
			const [left] = await sql(
				`SELECT status FROM form_files WHERE public_id = '${a.id}'`,
			);
			expect(left.status).toBe("deleting");
			/* S3 really failed: the object is still there, so this is not the "young row" path */
			expect(objects.has(objectKeyA)).toBe(true);
			failDeletes.on = false;
			/* the sweep leaves a row alone until the presigned URL it came from has expired */
			await age(`public_id = '${a.id}'`);
			const swept = await FormFilesService.getInstance().sweep();
			expect(swept.files).toBeGreaterThanOrEqual(1);
			expect(await gone(a.id)).toBe(true);
			expect(objects.has(objectKeyA)).toBe(false);

			const b = await upload(f.slug, PDF);
			await submit(f.slug, f.version, { [fid(1)]: { files: [{ id: b.id }] } });
			expect(
				(await call("DELETE", `/forms/${f.id}/responses`, "a")).status,
			).toBe(200);
			await vi.waitFor(async () => expect(await gone(b.id)).toBe(true));
		});

		it("AC21 the sweep removes old abandoned files and keeps new and attached ones", async () => {
			const f = await makeForm();
			const oldPending = await presign(f.slug, {
				fieldId: fid(1),
				name: "a.pdf",
				size: 10,
				type: "application/pdf",
			});
			const oldReady = await upload(f.slug, PDF);
			const fresh = await upload(f.slug, PDF);
			const attached = await upload(f.slug, PDF);
			await submit(f.slug, f.version, {
				[fid(1)]: { files: [{ id: attached.id }] },
			});
			await sql(
				`UPDATE form_files SET created_at = now() - interval '25 hours' WHERE public_id IN ('${oldPending.data.id}', '${oldReady.id}', '${attached.id}')`,
			);
			await FormFilesService.getInstance().sweep();
			const left = (
				await sql(`SELECT public_id FROM form_files WHERE form_id = ${f.id}`)
			).map((r) => r.public_id);
			expect(left).toContain(fresh.id);
			expect(left).toContain(attached.id);
			expect(left).not.toContain(oldPending.data.id);
			expect(left).not.toContain(oldReady.id);
		});

		it("AC22 purge deletes a form's objects first and keeps the form when one fails", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF);
			await sql(
				`UPDATE forms SET deleted_at = now() - interval '31 days' WHERE id = ${f.id}`,
			);
			await age(`form_id = ${f.id}`, "40 days");
			const objectKey = await keyOf(a.id);
			expect(objects.has(objectKey)).toBe(true);
			failDeletes.on = true;
			await purgeForms();
			expect(await sql(`SELECT 1 FROM forms WHERE id = ${f.id}`)).toHaveLength(
				1,
			);
			expect(
				await sql(`SELECT 1 FROM form_files WHERE public_id = '${a.id}'`),
			).toHaveLength(1);
			failDeletes.on = false;
			await purgeForms();
			expect(await sql(`SELECT 1 FROM forms WHERE id = ${f.id}`)).toHaveLength(
				0,
			);
			expect(objects.has(objectKey)).toBe(false);
		});
	});

	describe("definition, csv", () => {
		it("AC23 changing kinds or max on an answered question works, changing its type is 409", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF);
			await submit(f.slug, f.version, { [fid(1)]: { files: [{ id: a.id }] } });
			const got = await call("GET", `/forms/${f.id}`, "a");
			const field = got.data.definition.sections[0].fields[0];
			const edit = (extra: any) =>
				call("PATCH", `/forms/${f.id}`, "a", {
					version: got.data.version,
					definition: {
						sections: [
							{
								...got.data.definition.sections[0],
								fields: [{ ...field, ...extra }],
							},
						],
					},
				});
			expect((await edit({ files: { kinds: ["image"], max: 5 } })).status).toBe(
				200,
			);
			const again = await call("GET", `/forms/${f.id}`, "a");
			const re = (extra: any) =>
				call("PATCH", `/forms/${f.id}`, "a", {
					version: again.data.version,
					definition: {
						sections: [
							{
								...again.data.definition.sections[0],
								fields: [
									{ ...again.data.definition.sections[0].fields[0], ...extra },
								],
							},
						],
					},
				});
			expect((await re({ type: "short_text" })).status).toBe(409);
		});

		it("AC25 the CSV cell is name and link, with a formula-looking name neutralised", async () => {
			const f = await makeForm();
			const a = await upload(f.slug, PDF, "application/pdf", "=cmd.pdf");
			await submit(f.slug, f.version, { [fid(1)]: { files: [{ id: a.id }] } });
			const csv = await call("GET", `/forms/${f.id}/export`, "a");
			expect(csv.status).toBe(200);
			expect(csv.text).toContain(`dashboard/forms/files/${a.id}`);
			expect(csv.text).toContain(`"'=cmd.pdf: `);
			const sum = await call("GET", `/forms/${f.id}/summary`, "a");
			expect(sum.data.fields[0]).toMatchObject({
				type: "file_upload",
				answered: 1,
				files: 1,
			});
		});

		describe("logs (AC26)", () => {
			it("one outcome line per file call, never a file name, a key or an IP", async () => {
				const f = await makeForm();
				const ip = "203.0.113.77";
				const secretName = "Ada-Lovelace-passport-scan.pdf";
				const seen: string[] = [];
				const sink = new Writable({
					write(chunk, _e, done) {
						seen.push(String(chunk));
						done();
					},
				});
				const capture = new transports.Stream({ stream: sink });
				logger.add(capture);
				let key = "";
				try {
					const p = await presign(
						f.slug,
						{
							fieldId: fid(1),
							name: secretName,
							size: PDF.length,
							type: "application/pdf",
						},
						ip,
					);
					key = await keyOf(p.data.id);
					objects.set(key, PDF);
					await call(
						"POST",
						`/forms/public/${f.slug}/files/${p.data.id}/confirm`,
						undefined,
						undefined,
						ip,
					);
					await submit(
						f.slug,
						f.version,
						{ [fid(1)]: { files: [{ id: p.data.id }] } },
						ip,
					);
					const bad = await presign(
						f.slug,
						{ fieldId: fid(1), name: secretName, size: 5, type: "image/png" },
						ip,
					);
					expect(bad.status).toBe(400);
					await call("GET", `/forms/files/${p.data.id}/link`, "a");
				} finally {
					logger.remove(capture);
				}
				const all = seen.join("\n");
				expect(all).toMatch(/form file presign: form=\d+ file=\S+ outcome=ok/);
				expect(all).toMatch(
					/form file confirm: form=\d+ file=\S+ outcome=ready/,
				);
				expect(all).toMatch(/form file link: form=\d+ file=\S+ outcome=ok/);
				expect(all).not.toContain(secretName);
				expect(all).not.toContain("Ada-Lovelace");
				expect(all).not.toContain(key);
				expect(all).not.toContain(ip);
			});
		});

		describe("gate 4 fixes", () => {
			const hostile = () => new TextEncoder().encode("MZ evil bytes....");

			it("F1 the owner link signs a final key, so an overwrite of the upload URL after confirm changes nothing", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF);
				const [row] = await sql(
					`SELECT key FROM form_files WHERE public_id = '${a.id}'`,
				);
				expect(row.key).toMatch(/\/ready\/[^/]+\.pdf$/);
				const staging = row.key.replace("/ready/", "/");
				/* confirm deletes the staging object once the copy is verified */
				await vi.waitFor(() => expect(objects.has(staging)).toBe(false));
				/* the attacker PUTs again to the still-valid presigned URL */
				objects.set(staging, hostile());
				expect(Array.from(objects.get(row.key) ?? [])).toEqual(Array.from(PDF));
				const link = await call("GET", `/forms/files/${a.id}/link`, "a");
				expect(new URL(link.data.url).pathname).toContain("/ready/");
				expect(
					new URL(link.data.url).pathname.endsWith(
						staging.split("/").pop() as string,
					),
				).toBe(true);
				expect(new URL(link.data.url).pathname).not.toBe(`/${staging}`);
			});

			it("F1 bytes swapped between the check and the copy are caught on the copy", async () => {
				const f = await makeForm();
				evilCopy.on = true;
				const bad = await upload(f.slug, PDF);
				expect(bad.confirm.status).toBe(422);
				expect(await gone(bad.id)).toBe(true);
				expect(
					[...objects.keys()].filter((k) => k.includes(`/${f.id}/`)),
				).toHaveLength(0);
			});

			it("F1 the sweep deletes a staging object written after confirm; the final object stays", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF);
				const [row] = await sql(
					`SELECT key FROM form_files WHERE public_id = '${a.id}'`,
				);
				const staging = row.key.replace("/ready/", "/");
				await vi.waitFor(() => expect(objects.has(staging)).toBe(false));
				objects.set(staging, hostile());
				await sql(
					`UPDATE form_files SET confirmed_at = now() - interval '10 minutes' WHERE public_id = '${a.id}'`,
				);
				await FormFilesService.getInstance().sweep();
				expect(objects.has(staging)).toBe(false);
				expect(objects.has(row.key)).toBe(true);
			});

			it("F2 a deleted upload keeps its row until the presigned URL has expired, then the sweep cleans a late PUT", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				const key = await keyOf(p.data.id);
				expect(
					(await call("DELETE", `/forms/public/${f.slug}/files/${p.data.id}`))
						.status,
				).toBe(200);
				const [young] = await sql(
					`SELECT status FROM form_files WHERE public_id = '${p.data.id}'`,
				);
				expect(young.status).toBe("deleting");
				/* the attacker's late PUT, with the row still there to find it */
				objects.set(key, hostile());
				await FormFilesService.getInstance().sweep();
				expect(
					await sql(
						`SELECT 1 FROM form_files WHERE public_id = '${p.data.id}'`,
					),
				).toHaveLength(1);
				await age(`public_id = '${p.data.id}'`, "10 minutes");
				await FormFilesService.getInstance().sweep();
				expect(objects.has(key)).toBe(false);
				expect(
					await sql(
						`SELECT 1 FROM form_files WHERE public_id = '${p.data.id}'`,
					),
				).toHaveLength(0);
			});

			it("F4 old pending rows no longer count toward the cap, so abandoned uploads cannot lock a form", async () => {
				const f = await makeForm();
				await sql(
					`INSERT INTO form_files (public_id, form_id, owner_id, field_id, key, name, size_bytes, mime, status, created_at)
				 SELECT 'old' || lpad(g::text, 19, '0'), ${f.id}, ${ids.a}, '${fid(1)}', 'dev/form-files/${f.id}/old' || g, 'x.pdf', 10, 'application/pdf', 'pending', now() - interval '20 minutes' FROM generate_series(1, 500) g`,
				);
				expect(
					(
						await presign(f.slug, {
							fieldId: fid(1),
							name: "a.pdf",
							size: 10,
							type: "application/pdf",
						})
					).status,
				).toBe(201);
			});

			it("F5 the sweep drains a backlog larger than one batch", async () => {
				const f = await makeForm();
				await sql(
					`INSERT INTO form_files (public_id, form_id, owner_id, field_id, key, name, size_bytes, mime, status, created_at)
				 SELECT 'bk' || lpad(g::text, 20, '0'), ${f.id}, ${ids.a}, '${fid(1)}', 'dev/form-files/${f.id}/bk' || g, 'x.pdf', 10, 'application/pdf', 'pending', now() - interval '2 hours' FROM generate_series(1, 1100) g`,
				);
				const out = await FormFilesService.getInstance().sweep();
				expect(out.files).toBeGreaterThanOrEqual(1100);
				expect(
					await sql(`SELECT 1 FROM form_files WHERE form_id = ${f.id}`),
				).toHaveLength(0);
			}, 120_000);

			it("round 2: a confirm that fails after the copy leaves no object behind (S3 error, then the retry works)", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				const head = StorageService.getInstance().head as unknown as ReturnType<
					typeof vi.fn
				>;
				const real = async (k: string) => {
					const o = objects.get(k);
					return o ? { size: o.length } : null;
				};
				head.mockImplementationOnce(real);
				head.mockImplementationOnce(async () => {
					throw new Error("s3 down");
				});
				const failed = await confirm(f.slug, p.data.id);
				expect(failed.status).toBe(500);
				expect(
					[...objects.keys()].filter((k) => k.includes(`/${f.id}/ready/`)),
				).toHaveLength(0);
				const [row] = await sql(
					`SELECT status FROM form_files WHERE public_id = '${p.data.id}'`,
				);
				expect(row.status).toBe("pending");
				expect((await confirm(f.slug, p.data.id)).status).toBe(200);
			});

			it("round 3: concurrent confirms of one file are serialised, so a late re-PUT cannot overwrite the verified object", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				const staging = await keyOf(p.data.id);
				objects.set(staging, PDF);
				const final = staging.replace(/\/([^/]+)$/, "/ready/$1");
				const copy = StorageService.getInstance().copy as unknown as ReturnType<
					typeof vi.fn
				>;
				const before = copy.mock.calls.length;
				/* the attacker re-PUTs same-size evil bytes right after the first copy, while the second confirm waits */
				copy.mockImplementationOnce(async (from: string, to: string) => {
					objects.set(to, objects.get(from) ?? new Uint8Array());
					await new Promise((res) => setTimeout(res, 150));
					objects.set(
						from,
						new TextEncoder().encode(
							"%PDF- evil, same size!"
								.slice(0, PDF.length)
								.padEnd(PDF.length, "x"),
						),
					);
				});
				const [x, y] = await Promise.all([
					confirm(f.slug, p.data.id),
					confirm(f.slug, p.data.id),
				]);
				expect([x.status, y.status]).toEqual([200, 200]);
				expect(copy.mock.calls.length - before).toBe(1);
				expect(Array.from(objects.get(final) ?? [])).toEqual(Array.from(PDF));
				const [row] = await sql(
					`SELECT status, key FROM form_files WHERE public_id = '${p.data.id}'`,
				);
				expect(row).toMatchObject({ status: "ready", key: final });
			});

			it("round 3: a confirm racing a discard ends consistent: no row in use and no object left", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				const copy = StorageService.getInstance().copy as unknown as ReturnType<
					typeof vi.fn
				>;
				copy.mockImplementationOnce(async (from: string, to: string) => {
					await new Promise((res) => setTimeout(res, 150));
					objects.set(to, objects.get(from) ?? new Uint8Array());
				});
				const racing = confirm(f.slug, p.data.id);
				await new Promise((res) => setTimeout(res, 40));
				const del = await call(
					"DELETE",
					`/forms/public/${f.slug}/files/${p.data.id}`,
				);
				const c = await racing;
				expect([200, 404, 409]).toContain(c.status);
				expect([200, 404]).toContain(del.status);
				await vi.waitFor(async () => expect(await gone(p.data.id)).toBe(true));
				expect(
					[...objects.keys()].filter((k) => k.includes(`/form-files/${f.id}/`)),
				).toHaveLength(0);
			});

			it("round 3: a staging object that vanished mid-confirm is a 409, not a 500", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				const copy = StorageService.getInstance().copy as unknown as ReturnType<
					typeof vi.fn
				>;
				copy.mockImplementationOnce(async () => {
					throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
				});
				expect((await confirm(f.slug, p.data.id)).status).toBe(409);
				expect(await gone(p.data.id)).toBe(true);
			});

			it("round 3: a ready file that is already due for the sweep cannot be attached", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF);
				await age(`public_id = '${a.id}'`, "25 hours");
				const r = await submit(f.slug, f.version, {
					[fid(1)]: { files: [{ id: a.id }] },
				});
				expect(r.status).toBe(400);
			});

			it("round 3: discarding a ready file also removes anything re-PUT to its staging key", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF);
				const [row] = await sql(
					`SELECT key FROM form_files WHERE public_id = '${a.id}'`,
				);
				const staging = row.key.replace("/ready/", "/");
				await vi.waitFor(() => expect(objects.has(staging)).toBe(false));
				objects.set(staging, new TextEncoder().encode("late put"));
				expect(
					(await call("DELETE", `/forms/public/${f.slug}/files/${a.id}`))
						.status,
				).toBe(200);
				expect(objects.has(staging)).toBe(false);
				expect(objects.has(row.key)).toBe(false);
			});

			it("round 2: a copy that is a different size from the declared size is refused even if the header is a real PDF", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				const copy = StorageService.getInstance().copy as unknown as ReturnType<
					typeof vi.fn
				>;
				copy.mockImplementationOnce(async (from: string, to: string) => {
					objects.set(
						to,
						Uint8Array.from([...(objects.get(from) ?? []), 1, 2, 3, 4]),
					);
				});
				expect((await confirm(f.slug, p.data.id)).status).toBe(422);
				expect(
					[...objects.keys()].filter((k) => k.includes(`/${f.id}/ready/`)),
				).toHaveLength(0);
			});

			it("round 2: the sweep never deletes a pending upload that is still inside its confirm window", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				await age(`public_id = '${p.data.id}'`, "5 minutes");
				await FormFilesService.getInstance().sweep();
				const [row] = await sql(
					`SELECT status FROM form_files WHERE public_id = '${p.data.id}'`,
				);
				expect(row.status).toBe("pending");
				expect((await confirm(f.slug, p.data.id)).status).toBe(200);
			});

			it("round 2: an edit drops files only for the active file questions; an archived question keeps its files", async () => {
				const created = await call("POST", "/forms", "a", {
					title: "Two files",
				});
				const field = (n: number) => ({
					id: fid(n),
					type: "file_upload",
					label: `F${n}`,
					required: false,
					files: { kinds: ["pdf"], max: 2 },
				});
				const patched = await call("PATCH", `/forms/${created.data.id}`, "a", {
					version: created.data.version,
					definition: {
						sections: [
							{
								id: "s00000000001",
								title: "One",
								fields: [field(1), field(2)],
							},
						],
					},
				});
				await call("POST", `/forms/${created.data.id}/publish`, "a");
				const slug = created.data.slug as string;
				const up = async (fieldId: string) => {
					const p = await presign(slug, {
						fieldId,
						name: "a.pdf",
						size: PDF.length,
						type: "application/pdf",
					});
					objects.set(await keyOf(p.data.id), PDF);
					await confirm(slug, p.data.id);
					return p.data.id as string;
				};
				const a1 = await up(fid(1));
				const b1 = await up(fid(2));
				const sent = await call(
					"POST",
					`/forms/public/${slug}/responses`,
					undefined,
					{
						version: patched.data.version,
						answers: {
							[fid(1)]: { files: [{ id: a1 }] },
							[fid(2)]: { files: [{ id: b1 }] },
						},
						idempotencyKey: crypto.randomUUID(),
					},
				);
				const token = sent.data.editToken as string;
				const status = async (id: string) =>
					(
						await sql(`SELECT status FROM form_files WHERE public_id = '${id}'`)
					)[0]?.status;

				/* archive question 2 (remove it from the definition); its file must survive an edit of question 1 */
				const got = await call("GET", `/forms/${created.data.id}`, "a");
				const kept = got.data.definition.sections[0].fields.filter(
					(x: any) => x.id === fid(1),
				);
				const after = await call("PATCH", `/forms/${created.data.id}`, "a", {
					version: got.data.version,
					definition: {
						sections: [{ ...got.data.definition.sections[0], fields: kept }],
					},
				});
				expect(after.status).toBe(200);
				const a2 = await up(fid(1));
				const save = await call(
					"PUT",
					`/forms/public/${slug}/edit`,
					undefined,
					{
						token,
						version: after.data.version,
						answers: { [fid(1)]: { files: [{ id: a2 }] } },
					},
				);
				expect(save.status).toBe(200);
				expect(await status(b1)).toBe("ready");
				expect(
					(
						await sql(
							`SELECT response_id FROM form_files WHERE public_id = '${b1}'`,
						)
					)[0].response_id,
				).toBeTruthy();
				/* question 1's old file was replaced, so it leaves use */
				await vi.waitFor(async () =>
					expect(["deleting", undefined]).toContain(await status(a1)),
				);

				/* an edit down to no files at all drops question 1's file too */
				const empty = await call(
					"PUT",
					`/forms/public/${slug}/edit`,
					undefined,
					{ token, version: after.data.version, answers: {} },
				);
				expect(empty.status).toBe(200);
				await vi.waitFor(async () =>
					expect(["deleting", undefined]).toContain(await status(a2)),
				);
				expect(await status(b1)).toBe("ready");
			});

			it("F6 two confirms racing on one file leave it ready, with its object in place", async () => {
				const f = await makeForm();
				const p = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				const [x, y] = await Promise.all([
					confirm(f.slug, p.data.id),
					confirm(f.slug, p.data.id),
				]);
				expect([x.status, y.status]).toEqual([200, 200]);
				const [row] = await sql(
					`SELECT status, key FROM form_files WHERE public_id = '${p.data.id}'`,
				);
				expect(row.status).toBe("ready");
				expect(objects.has(row.key)).toBe(true);
			});

			it("an already ready file confirms again even after the form has closed", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF);
				await sql(
					`UPDATE forms SET closes_at = now() - interval '1 minute' WHERE id = ${f.id}`,
				);
				expect((await confirm(f.slug, a.id)).status).toBe(200);
			});

			it("M2 a file cannot be attached to another question, or while it is deleting", async () => {
				const created = await call("POST", "/forms", "a", { title: "Two" });
				const field = (n: number) => ({
					id: fid(n),
					type: "file_upload",
					label: `F${n}`,
					required: false,
					files: { kinds: ["pdf"], max: 1 },
				});
				const patched = await call("PATCH", `/forms/${created.data.id}`, "a", {
					version: created.data.version,
					definition: {
						sections: [
							{
								id: "s00000000001",
								title: "One",
								fields: [field(1), field(2)],
							},
						],
					},
				});
				await call("POST", `/forms/${created.data.id}/publish`, "a");
				const slug = created.data.slug as string;
				const p = await presign(slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				});
				objects.set(await keyOf(p.data.id), PDF);
				await confirm(slug, p.data.id);
				const wrong = await submit(slug, patched.data.version, {
					[fid(2)]: { files: [{ id: p.data.id }] },
				});
				expect(wrong.status).toBe(400);
				await sql(
					`UPDATE form_files SET status = 'deleting' WHERE public_id = '${p.data.id}'`,
				);
				const dead = await submit(slug, patched.data.version, {
					[fid(1)]: { files: [{ id: p.data.id }] },
				});
				expect(dead.status).toBe(400);
				expect(
					await sql(
						`SELECT 1 FROM form_responses WHERE form_id = ${created.data.id}`,
					),
				).toHaveLength(0);
			});

			it("m1 the instructor quota refuses a confirm that would pass 5 GB across forms", async () => {
				const other = await makeForm();
				const f = await makeForm();
				await sql(
					`INSERT INTO form_files (public_id, form_id, owner_id, field_id, key, name, size_bytes, mime, status)
				 SELECT 'oq' || lpad(g::text, 20, '0'), ${other.id}, ${ids.a}, '${fid(1)}', 'dev/oq/${other.id}/' || g, 'x.pdf', 5242880, 'application/pdf', 'ready' FROM generate_series(1, 1024) g`,
				);
				const full = await upload(f.slug, PDF);
				/* the 5 GB of seeded rows would block every later upload by this instructor */
				await sql(`DELETE FROM form_files WHERE form_id = ${other.id}`);
				expect(full.confirm.status).toBe(409);
				expect(full.confirm.text).toMatch(/cannot take more files/);
			});

			it("m6 resolve rewrites name, size and type from the database even when the validator is bypassed", async () => {
				const f = await makeForm();
				const a = await upload(f.slug, PDF, "application/pdf", "real name.pdf");
				const [form] = await sql(
					`SELECT definition FROM forms WHERE id = ${f.id}`,
				);
				const out = await getDb().transaction((tx) =>
					FormFilesService.getInstance().resolve(
						tx,
						form.definition,
						f.id,
						{
							[fid(1)]: {
								files: [
									{ id: a.id, name: "evil.exe", size: 1, type: "text/html" },
								],
							},
						},
						null,
					),
				);
				expect(out.answers[fid(1)]).toEqual({
					files: [
						{
							id: a.id,
							name: "real name.pdf",
							size: PDF.length,
							type: "application/pdf",
						},
					],
				});
			});
		});

		describe("presign details", () => {
			it("m2 a deleted form is 404 and a full form is 410", async () => {
				const f = await makeForm();
				const body = {
					fieldId: fid(1),
					name: "a.pdf",
					size: 10,
					type: "application/pdf",
				};
				await sql(`UPDATE forms SET response_count = 2000 WHERE id = ${f.id}`);
				expect((await presign(f.slug, body)).status).toBe(410);
				await sql(
					`UPDATE forms SET response_count = 0, deleted_at = now() WHERE id = ${f.id}`,
				);
				expect((await presign(f.slug, body)).status).toBe(404);
			});

			it("m2 an archived question and a non-file question are refused on fieldId; bad type and size name their own field", async () => {
				const created = await call("POST", "/forms", "a", { title: "Mixed" });
				const text = {
					id: fid(3),
					type: "short_text",
					label: "T",
					required: false,
				};
				const file = {
					id: fid(1),
					type: "file_upload",
					label: "F",
					required: false,
					files: { kinds: ["pdf"], max: 1 },
				};
				const v1 = await call("PATCH", `/forms/${created.data.id}`, "a", {
					version: created.data.version,
					definition: {
						sections: [
							{ id: "s00000000001", title: "One", fields: [file, text] },
						],
					},
				});
				await call("POST", `/forms/${created.data.id}/publish`, "a");
				const slug = created.data.slug as string;
				const base = { name: "a.pdf", size: 10, type: "application/pdf" };
				const nonFile = await presign(slug, { ...base, fieldId: fid(3) });
				expect(nonFile.status).toBe(400);
				expect(Object.keys(nonFile.json.error ?? {})).toContain("fieldId");
				/* archive the file question by removing it */
				await call("PATCH", `/forms/${created.data.id}`, "a", {
					version: v1.data.version,
					definition: {
						sections: [{ id: "s00000000001", title: "One", fields: [text] }],
					},
				});
				const archived = await presign(slug, { ...base, fieldId: fid(1) });
				expect(archived.status).toBe(400);
				expect(Object.keys(archived.json.error ?? {})).toContain("fieldId");

				const f = await makeForm();
				const badType = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.png",
					size: 10,
					type: "image/png",
				});
				expect(Object.keys(badType.json.error ?? {})).toContain("type");
				const badSize = await presign(f.slug, {
					fieldId: fid(1),
					name: "a.pdf",
					size: 0,
					type: "application/pdf",
				});
				expect(Object.keys(badSize.json.error ?? {})).toContain("size");
			});

			it("m2 confirm and delete are not counted by the presign limit", async () => {
				const f = await makeForm();
				const ip = "172.31.7.7";
				const redis = CacheService.getInstance().redis;
				const body = {
					fieldId: fid(1),
					name: "a.pdf",
					size: PDF.length,
					type: "application/pdf",
				};
				const p = await presign(f.slug, body, ip);
				objects.set(await keyOf(p.data.id), PDF);
				await call(
					"POST",
					`/forms/public/${f.slug}/files/${p.data.id}/confirm`,
					undefined,
					undefined,
					ip,
				);
				await call(
					"DELETE",
					`/forms/public/${f.slug}/files/${p.data.id}`,
					undefined,
					undefined,
					ip,
				);
				await call(
					"DELETE",
					`/forms/public/${f.slug}/files/${p.data.id}`,
					undefined,
					undefined,
					ip,
				);
				const [key] = await redis.keys(`forms:rl:file:${f.id}:*`);
				expect(Number(await redis.get(key as string))).toBe(1);
			});
		});
	});
});
