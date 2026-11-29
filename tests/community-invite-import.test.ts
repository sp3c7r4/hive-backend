import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - The two halves of inviting from a file: the template a host downloads, and the
 * parser that turns an uploaded .txt/.csv/.xlsx into the addresses the bulk endpoint then
 * reports on per address.
 *
 * What matters here is that the template and the parser agree on one column (`email`), that
 * an address is never invented from a stray cell, and that the parse is not a way past the
 * admin guard. Requires local Postgres + Redis.
 */

const OWNER_AUTH = "auth:invite-file-owner";
const STUDENT_AUTH = "auth:invite-file-student";
const OWNER_EMAIL = "invite.file.owner@hive.test";
const STUDENT_EMAIL = "invite.file.student@hive.test";
const SLUG = "invite-file-community";

let db: ReturnType<typeof getDb>;
let app: Hono;
const tokens: Record<string, string> = {};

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
		`DELETE FROM users WHERE lower(email) IN ('${OWNER_EMAIL}', '${STUDENT_EMAIL}')`,
	);
};

const template = (authId: string, format: string) =>
	app.request(`/api/v1/communities/${SLUG}/invites/template?format=${format}`, {
		headers: { Authorization: `Bearer ${tokens[authId] as string}` },
	});

const upload = (
	authId: string,
	content: string | File,
	filename: string,
	type = "text/plain",
) => {
	const form = new FormData();
	const file =
		typeof content === "string"
			? new File([content], filename, { type })
			: content;
	form.append("file", file, filename);
	return app.request(`/api/v1/communities/${SLUG}/invites/import`, {
		method: "POST",
		headers: { Authorization: `Bearer ${tokens[authId] as string}` },
		body: form,
	});
};

const json = async (res: Response) => (await res.json()) as any;

const xlsxBlob = (rows: string[][]) => {
	const book = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Invites");
	const buffer = XLSX.write(book, {
		type: "buffer",
		bookType: "xlsx",
	}) as Buffer;
	return new File([new Uint8Array(buffer)], "invites.xlsx", {
		type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	});
};

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;
	const jwt = JwtService.getInstance();
	const cache = CacheService.getInstance();

	const mkUser = async (first: string, email: string, roles: string[]) => {
		const id = (
			await one(
				`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('${first}', 'Tester', '${email}', true) RETURNING id`,
			)
		).id as number;
		for (const role of roles) {
			await sql(
				`INSERT INTO user_roles (user_id, role) VALUES (${id}, '${role}')`,
			);
		}
		return id;
	};

	const ownerId = await mkUser("Own", OWNER_EMAIL, ["instructor"]);
	const studentId = await mkUser("Stu", STUDENT_EMAIL, ["student"]);

	for (const [authId, id, email, roles] of [
		[OWNER_AUTH, ownerId, OWNER_EMAIL, ["instructor"]],
		[STUDENT_AUTH, studentId, STUDENT_EMAIL, ["student"]],
	] as [string, number, string, string[]][]) {
		tokens[authId] = jwt.generateToken(authId);
		await cache.set(authId, {
			id,
			email,
			firstName: "File",
			roles,
			isAuthenticated: true,
		});
	}

	const communityId = (
		await one(
			`INSERT INTO communities (name, slug, owner_id) VALUES ('Invite File Community', '${SLUG}', ${ownerId}) RETURNING id`,
		)
	).id as number;

	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${ownerId}, 'instructor', 'owner', 'active')`,
	);
	await sql(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status) VALUES (${communityId}, ${studentId}, 'student', 'member', 'active')`,
	);
});

afterAll(async () => {
	const cache = CacheService.getInstance();
	for (const key of [OWNER_AUTH, STUDENT_AUTH]) await cache.delete(key);
	await cleanup();
});

describe("the template", () => {
	it("hands the host a csv whose only column is email", async () => {
		const res = await template(OWNER_AUTH, "csv");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/csv");
		expect(res.headers.get("content-disposition")).toContain(
			"hive-invite-template.csv",
		);

		const lines = (await res.text()).trim().split(/\r?\n/);
		expect(lines[0]).toBe("email");
	});

	it("hands the host an xlsx that opens on the same column", async () => {
		const res = await template(OWNER_AUTH, "xlsx");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("spreadsheetml.sheet");

		const book = XLSX.read(Buffer.from(await res.arrayBuffer()), {
			type: "buffer",
		});
		const rows = XLSX.utils.sheet_to_json<string[]>(
			book.Sheets[book.SheetNames[0] ?? ""] as XLSX.WorkSheet,
			{ header: 1, raw: false },
		) as string[][];
		expect(rows[0]?.[0]).toBe("email");
	});

	it("refuses a format it cannot build", async () => {
		const res = await template(OWNER_AUTH, "pdf");
		expect(res.status).toBe(400);
	});

	it("keeps a plain member out", async () => {
		expect((await template(STUDENT_AUTH, "csv")).status).toBe(403);
	});
});

describe("reading an uploaded list", () => {
	it("takes addresses out of a text file, once each, and counts the rest", async () => {
		const res = await upload(
			OWNER_AUTH,
			"ada@example.com\nchidi@example.com, ada@example.com\nnot-an-email\n",
			"invites.txt",
		);
		expect(res.status).toBe(200);

		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.emails.sort()).toEqual([
			"ada@example.com",
			"chidi@example.com",
		]);
		expect(body.data.ignored).toBe(1);
	});

	it("reads a header row without inviting the word email", async () => {
		const res = await upload(
			OWNER_AUTH,
			"email\nada@example.com\n",
			"invites.csv",
			"text/csv",
		);
		const body = await json(res);
		expect(body.data.emails).toEqual(["ada@example.com"]);
		expect(body.data.ignored).toBe(0);
	});

	it("reads the first column of a spreadsheet", async () => {
		const res = await upload(
			OWNER_AUTH,
			xlsxBlob([["email"], ["ada@example.com"], ["chidi@example.com"]]),
			"invites.xlsx",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		);
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.data.emails.sort()).toEqual([
			"ada@example.com",
			"chidi@example.com",
		]);
	});

	it("answers 400 for a list with nothing usable in it", async () => {
		const res = await upload(OWNER_AUTH, "hello there\n", "invites.txt");
		expect(res.status).toBe(400);
	});

	it("answers 400 for a file type it does not read", async () => {
		const res = await upload(OWNER_AUTH, "whatever", "invites.pdf");
		expect(res.status).toBe(400);
	});

	it("keeps a plain member out", async () => {
		const res = await upload(STUDENT_AUTH, "ada@example.com", "invites.txt");
		expect(res.status).toBe(403);
	});
});
