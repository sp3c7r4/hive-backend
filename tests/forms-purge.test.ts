import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "@/config";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { purgeForms } from "@/modules/forms/forms.purge";
import { StorageService } from "@/services/storage.service";

describe("forms purge", () => {
	const stamp = Date.now();
	const sql = async (s: string) => (await getDb().execute(s)).rows as any[];
	let ownerId = 0;
	const def = `'{"sections":[]}'::jsonb`;

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		const [u] = await sql(
			`INSERT INTO users (first_name, last_name, email, onboarded) VALUES ('p', 'Purge', 'purge.${stamp}@hive.test', true) RETURNING id`,
		);
		ownerId = Number(u.id);
	});
	afterAll(async () => {
		await sql(`DELETE FROM forms WHERE owner_id = ${ownerId}`);
		await sql(`DELETE FROM users WHERE id = ${ownerId}`);
	});

	it("hard-deletes a form deleted 31 days ago with its responses, keeps a 10 day old one, and clears old ip hashes", async () => {
		const mk = async (slug: string, deletedDays: number | null) =>
			Number(
				(
					await sql(
						`INSERT INTO forms (owner_id, slug, title, definition, deleted_at) VALUES (${ownerId}, '${slug}', 't', ${def}, ${deletedDays === null ? "NULL" : `now() - interval '${deletedDays} days'`}) RETURNING id`,
					)
				)[0].id,
			);
		const old = await mk(`po${stamp}`.slice(0, 20), 31);
		const recent = await mk(`pr${stamp}`.slice(0, 20), 10);
		const live = await mk(`pl${stamp}`.slice(0, 20), null);
		for (const [fid, days, key] of [
			[old, 40, "a"],
			[recent, 1, "b"],
			[live, 45, "c"],
			[live, 2, "d"],
		] as const)
			await sql(
				`INSERT INTO form_responses (form_id, answers, form_version, submitted_at, ip_hash, idempotency_key) VALUES (${fid}, '{}'::jsonb, 1, now() - interval '${days} days', 'hash', '${key}-${stamp}')`,
			);
		const result = await purgeForms();
		expect(result.formsDeleted).toBeGreaterThanOrEqual(1);
		expect(await sql(`SELECT 1 FROM forms WHERE id = ${old}`)).toHaveLength(0);
		expect(
			await sql(`SELECT 1 FROM form_responses WHERE form_id = ${old}`),
		).toHaveLength(0);
		expect(await sql(`SELECT 1 FROM forms WHERE id = ${recent}`)).toHaveLength(
			1,
		);
		const hashes = await sql(
			`SELECT idempotency_key AS k, ip_hash AS h FROM form_responses WHERE form_id = ${live} ORDER BY k`,
		);
		expect(hashes.map((r) => r.h)).toEqual([null, "hash"]);
	});

	it("deletes a purged form's own unused cover, and never another user's object or a shared one", async () => {
		const del = vi
			.spyOn(StorageService.getInstance(), "delete")
			.mockResolvedValue({} as never);
		const key = (owner: number | string, name: string) =>
			`images/covers/${owner}/${name}-${stamp}.webp`;
		const url = (k: string) => `${config.cdn.url}${k}`;
		const own = key(ownerId, "own");
		const shared = key(ownerId, "shared");
		const foreign = key(999999, "someone-else");
		const outside = `images/feed/${ownerId}/feed-${stamp}.webp`;
		const mk = (slug: string, cover: string, deleted: boolean) =>
			sql(
				`INSERT INTO forms (owner_id, slug, title, definition, cover_image_url, deleted_at) VALUES (${ownerId}, '${slug}', 't', ${def}, '${cover}', ${deleted ? "now() - interval '40 days'" : "NULL"})`,
			);
		await mk(`co${stamp}`.slice(0, 20), url(own), true);
		await mk(`cs${stamp}`.slice(0, 20), url(shared), true);
		await mk(`ck${stamp}`.slice(0, 20), url(shared), false);
		await mk(`cf${stamp}`.slice(0, 20), url(foreign), true);
		await mk(`cx${stamp}`.slice(0, 20), url(outside), true);
		await purgeForms();
		const keys = del.mock.calls.map((c) => c[0]);
		expect(keys).toContain(own);
		expect(keys).not.toContain(shared);
		expect(keys).not.toContain(foreign);
		expect(keys).not.toContain(outside);
		del.mockRestore();
	});
});
