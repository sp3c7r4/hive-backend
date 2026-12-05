import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import {
	signUnsubscribeToken,
	verifyUnsubscribeToken,
} from "@/modules/email-preferences/unsubscribe-token";

/**
 * @info - The Unsubscribe link is the only thing standing between a stranger and switching
 * someone else's email off, so the token rules are contracts: it round-trips, a tampered id or
 * signature is refused, and the route is POST only. Runs against the real database.
 */
describe("email unsubscribe", () => {
	let app: import("hono").Hono;
	const stamp = Date.now();
	const email = `unsub.${stamp}@example.com`;
	let userId: number;

	const sql = async (statement: string) =>
		(await getDb().execute(statement)).rows as any[];

	beforeAll(async () => {
		await connectPostgresDB(() => {});
		const { testApp } = await import("./setup");
		app = testApp;
		const [row] = await sql(
			`INSERT INTO users (first_name, last_name, email, onboarded)
			 VALUES ('Un', 'Sub', '${email}', true) RETURNING id`,
		);
		userId = row.id;
	});

	afterAll(async () => {
		await sql(`DELETE FROM users WHERE email = '${email}'`);
	});

	const post = (path: string) =>
		app.request(`/api/v1/email/${path}`, { method: "POST" });
	const off = async () =>
		(
			await sql(
				`SELECT marketing_emails_off_at AS o FROM users WHERE id = ${userId}`,
			)
		)[0].o;

	it("round-trips a token and refuses a forged or malformed one", () => {
		const token = signUnsubscribeToken(userId);
		expect(verifyUnsubscribeToken(token)).toBe(userId);
		expect(
			verifyUnsubscribeToken(`${userId + 1}.${token.split(".")[1]}`),
		).toBeNull();
		expect(verifyUnsubscribeToken(`${userId}.bad`)).toBeNull();
		expect(verifyUnsubscribeToken("garbage")).toBeNull();
		expect(verifyUnsubscribeToken("")).toBeNull();
	});

	it("unsubscribes, is idempotent, and resubscribes", async () => {
		const token = signUnsubscribeToken(userId);
		expect(await off()).toBeNull();
		expect((await post(`unsubscribe/${token}`)).status).toBe(200);
		expect(await off()).not.toBeNull();
		expect((await post(`unsubscribe/${token}`)).status).toBe(200);
		expect((await post(`resubscribe/${token}`)).status).toBe(200);
		expect(await off()).toBeNull();
	});

	it("rejects a bad token with 400 and changes nothing", async () => {
		const res = await post(`unsubscribe/${userId}.forged`);
		expect(res.status).toBe(400);
		expect(await off()).toBeNull();
	});

	it("does not unsubscribe on a GET, which mail scanners send", async () => {
		const token = signUnsubscribeToken(userId);
		const res = await app.request(`/api/v1/email/unsubscribe/${token}`);
		expect(res.status).not.toBe(200);
		expect(await off()).toBeNull();
	});
});
