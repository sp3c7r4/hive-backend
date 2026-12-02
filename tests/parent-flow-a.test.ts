import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { assertAdultRecipient } from "@/helpers/audience.helper";
import { CacheService } from "@/services/cache.service";
import { EncryptionService } from "@/services/encryption.service";
import { JwtService } from "@/services/jwt.service";

/**
 * @info - Flow A: a guardian creates a child account (spec 2026-11-29-parent-oversight, D10, D14,
 * D16, and the migration 0045 schema). Every case drives the real HTTP surface, because the
 * rules that matter here are guards and response shapes, not service internals.
 *
 * What this file pins down:
 * - no password ever leaves the server in a response
 * - the child is managed, has no email, and signs in by username
 * - one identical 401 for an unknown username and a wrong password
 * - progressive delay, then a lock, then a guardian unlock that clears both
 * - another guardian's link is a 404, never a 403
 * - a caller with no date of birth gets profile_incomplete, not a 403
 *
 * Requires local Postgres + Redis.
 */

const PARENT_EMAIL = "flowa.parent@hive.test";
const OTHER_PARENT_EMAIL = "flowa.other@hive.test";
const NODOB_PARENT_EMAIL = "flowa.nodob@hive.test";
const STUDENT_EMAIL = "flowa.student@hive.test";
const CHILD_USERNAME = "temi.flowa";
const PASSWORD = "guardian-set-123";

const authKey = (name: string) => `auth:flowa-${name}`;

let db: ReturnType<typeof getDb>;
let app: Hono;
let parentToken: string;
let parentId: number;
let otherParentToken: string;
let nodobToken: string;
let studentToken: string;

const sql = async (statement: string) => {
	const result = await db.execute(statement);
	return result.rows as any[];
};
const one = async (statement: string) => (await sql(statement))[0];

const cleanup = async () => {
	await sql(
		`DELETE FROM payments WHERE payer_id IN (SELECT id FROM users WHERE lower(coalesce(email,'')) LIKE 'flowa.%@hive.test')`,
	);
	await sql(
		`DELETE FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE slug = 'flowa-paid-course')`,
	);
	await sql(`DELETE FROM courses WHERE slug = 'flowa-paid-course'`);
	await sql(`DELETE FROM communities WHERE slug = 'flowa-community'`);
	await sql(
		`DELETE FROM parent_child_links WHERE parent_id IN (SELECT id FROM users WHERE lower(coalesce(email,'')) LIKE 'flowa.%@hive.test')`,
	);
	await sql(
		`DELETE FROM users WHERE lower(coalesce(email,'')) LIKE 'flowa.%@hive.test' OR username = '${CHILD_USERNAME}' OR username LIKE 'flowa.%'`,
	);
	await sql(
		`DELETE FROM user_roles WHERE user_id NOT IN (SELECT id FROM users)`,
	);
};

const seedUser = async (
	firstName: string,
	email: string | null,
	options: {
		role?: string;
		username?: string;
		dateOfBirth?: string;
		password?: string;
		accountType?: string;
	} = {},
) => {
	const hash = options.password
		? `'${await EncryptionService.getInstance().hash(options.password)}'`
		: "null";
	const [row] = await sql(
		`INSERT INTO users (first_name, last_name, email, username, date_of_birth, account_type, password_hash, onboarded, email_verified)
		 VALUES ('${firstName}', 'Test', ${email ? `'${email}'` : "null"}, ${options.username ? `'${options.username}'` : "null"},
		         ${options.dateOfBirth ? `'${options.dateOfBirth}'` : "null"}, '${options.accountType ?? "standard"}'::varchar,
		         ${hash}, true, true)
		 RETURNING id`,
	);
	if (options.role) {
		await sql(
			`INSERT INTO user_roles (user_id, role) VALUES (${row.id}, '${options.role}')`,
		);
	}
	return row.id as number;
};

const tokenFor = async (
	key: string,
	userId: number,
	email: string | null,
	roles: string[],
) => {
	const token = JwtService.getInstance().generateToken(key);
	await CacheService.getInstance().set(key, {
		id: userId,
		email,
		firstName: "Flow A",
		roles,
		isAuthenticated: true,
		emailVerified: true,
	});
	return token;
};

const post = (path: string, token: string, body: unknown, method = "POST") =>
	app.request(path, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});

const createChild = (token: string, overrides: Record<string, unknown> = {}) =>
	post("/api/v1/parents/children", token, {
		firstName: "Temi",
		lastName: "Adebayo",
		dateOfBirth: "2012-04-09",
		username: CHILD_USERNAME,
		relationship: "parent",
		password: PASSWORD,
		...overrides,
	});

const login = (identifier: string, password: string) =>
	app.request("/api/v1/auth/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ identifier, password, loginType: "password" }),
	});

beforeAll(async () => {
	await connectPostgresDB(() => {});
	db = getDb();
	await cleanup();

	const { testApp } = await import("./setup");
	app = testApp;

	parentId = await seedUser("Flow", PARENT_EMAIL, {
		role: "parent",
		dateOfBirth: "1985-02-11",
		password: "adult-parent-123",
	});
	const otherParentId = await seedUser("Other", OTHER_PARENT_EMAIL, {
		role: "parent",
		dateOfBirth: "1980-06-01",
	});
	const nodobId = await seedUser("NoDob", NODOB_PARENT_EMAIL, {
		role: "parent",
	});
	const studentId = await seedUser("Flow", STUDENT_EMAIL, {
		role: "student",
		dateOfBirth: "2009-01-01",
	});

	parentToken = await tokenFor(authKey("parent"), parentId, PARENT_EMAIL, [
		"parent",
	]);
	otherParentToken = await tokenFor(
		authKey("other"),
		otherParentId,
		OTHER_PARENT_EMAIL,
		["parent"],
	);
	nodobToken = await tokenFor(authKey("nodob"), nodobId, NODOB_PARENT_EMAIL, [
		"parent",
	]);
	studentToken = await tokenFor(authKey("student"), studentId, STUDENT_EMAIL, [
		"student",
	]);

	/* @info - Login budgets live in Redis and outlive the run, so a red run would poison the
	 *  next one. Clear this file's own keys: the shared IP counter and the two fixed usernames
	 *  the assertions below use. */
	await CacheService.getInstance().deleteMany([
		"auth:fail:ip:unknown",
		"auth:lock:u:flowa.nobody",
		"auth:fail:u:flowa.nobody",
		"auth:lock:u:temi.flowa",
		"auth:fail:u:temi.flowa",
	]);
});

afterAll(async () => {
	for (const key of ["parent", "other", "nodob", "student"]) {
		await CacheService.getInstance().delete(authKey(key));
	}
	await cleanup();
});

describe("Flow A: creating a child account", () => {
	let linkId: number;

	it("answers 201 with the child and the link, and never the password", async () => {
		const res = await createChild(parentToken);
		const text = await res.text();
		expect(res.status).toBe(201);
		expect(text).not.toContain(PASSWORD);
		expect(text.toLowerCase()).not.toContain("password");

		const body = JSON.parse(text) as any;
		expect(body.data.child.accountType).toBe("managed");
		expect(body.data.child.username).toBe(CHILD_USERNAME);
		expect(body.data.link.status).toBe("active");
		expect(body.data.link.consentMethod).toBe("parent_created");
		expect(body.data.link.isPrimary).toBe(true);
		linkId = body.data.link.id;
	});

	it("stores the child with no email and a date of birth", async () => {
		const row = await one(
			`SELECT email, account_type, date_of_birth::text AS dob, must_change_password
			 FROM users WHERE username = '${CHILD_USERNAME}'`,
		);
		expect(row.email).toBeNull();
		expect(row.account_type).toBe("managed");
		expect(row.dob).toBe("2012-04-09");
		expect(row.must_change_password).toBe(true);
	});

	it("refuses a username that is taken", async () => {
		const res = await createChild(parentToken, { username: CHILD_USERNAME });
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).error.message).toMatch(/username/i);
	});

	it("refuses a child who is 18 or over", async () => {
		const res = await createChild(parentToken, {
			username: "flowa.adult",
			dateOfBirth: "2000-01-01",
		});
		expect(res.status).toBe(409);
	});

	it("refuses a caller who is not a parent", async () => {
		const res = await createChild(studentToken);
		expect(res.status).toBe(403);
	});

	it("answers profile_incomplete for a parent with no date of birth", async () => {
		const res = await createChild(nodobToken);
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.error.code).toBe("profile_incomplete");
		expect(body.error.field).toBe("dateOfBirth");
	});

	it("answers 404 for another guardian's link, never 403", async () => {
		const reset = await post(
			`/api/v1/parents/children/${linkId}/reset-password`,
			otherParentToken,
			{ password: "another-parent-123" },
		);
		expect(reset.status).toBe(404);
		const unlock = await post(
			`/api/v1/parents/children/${linkId}/unlock`,
			otherParentToken,
			{},
		);
		expect(unlock.status).toBe(404);
	});

	it("answers 404, not 500, for a link id that is not a whole number", async () => {
		for (const bad of ["abc", "0", "-3", "1.5"]) {
			const overview = await post(
				`/api/v1/parents/children/${bad}/overview`,
				parentToken,
				undefined,
				"GET",
			);
			expect(overview.status, `overview ${bad}`).toBe(404);
			const unlock = await post(
				`/api/v1/parents/children/${bad}/unlock`,
				parentToken,
				{},
			);
			expect(unlock.status, `unlock ${bad}`).toBe(404);
		}
	});

	it("guards the child photo route: not your link 404, not a guardian 403, no file is a 4xx", async () => {
		const put = (token: string, id: number | string) =>
			app.request(`/api/v1/parents/children/${id}/avatar`, {
				method: "PUT",
				headers: { Authorization: `Bearer ${token}` },
				body: new FormData(),
			});
		expect((await put(otherParentToken, linkId)).status).toBe(404);
		expect((await put(parentToken, "abc")).status).toBe(404);
		expect((await put(studentToken, linkId)).status).toBe(403);
		const own = await put(parentToken, linkId);
		expect(own.status).toBeGreaterThanOrEqual(400);
		expect(own.status).toBeLessThan(500);
	});

	it("resets the password with a 204 and an empty body", async () => {
		const res = await post(
			`/api/v1/parents/children/${linkId}/reset-password`,
			parentToken,
			{ password: "second-password-123" },
		);
		expect(res.status).toBe(204);
		expect(await res.text()).toBe("");

		const oldPassword = await login(CHILD_USERNAME, PASSWORD);
		expect(oldPassword.status).toBe(401);

		const newPassword = await login(CHILD_USERNAME, "second-password-123");
		expect(newPassword.status).toBe(200);
	});

	it("tells the child to change the password, and stops once they do (AC3)", async () => {
		const signIn = await login(CHILD_USERNAME, "second-password-123");
		const signedIn = (await signIn.json()) as any;
		expect(signedIn.data.user.mustChangePassword).toBe(true);

		const change = await app.request("/api/v1/user/password", {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${signedIn.data.accessToken}`,
			},
			body: JSON.stringify({
				currentPassword: "second-password-123",
				newPassword: "second-password-123",
			}),
		});
		expect(change.status).toBe(200);

		const row = await one(
			`SELECT must_change_password FROM users WHERE username = '${CHILD_USERNAME}'`,
		);
		expect(row.must_change_password).toBe(false);
	});
});

describe("username login and lockout", () => {
	it("accepts the username and still accepts an email", async () => {
		const byUsername = await login(CHILD_USERNAME, "second-password-123");
		expect(byUsername.status).toBe(200);
		expect(((await byUsername.json()) as any).data.user.firstName).toBe("Temi");

		const byEmail = await login(PARENT_EMAIL, "adult-parent-123");
		expect(byEmail.status).toBe(200);
	});

	it("answers one identical 401 for an unknown username and a wrong password", async () => {
		const unknown = await login("flowa.nobody", "whatever-123");
		const wrong = await login(CHILD_USERNAME, "definitely-wrong-123");
		expect(unknown.status).toBe(401);
		expect(wrong.status).toBe(401);

		const a = (await unknown.json()) as any;
		const b = (await wrong.json()) as any;
		expect(a.error.message).toBe(b.error.message);
		expect(a.status).toBe(b.status);
	});

	it("slows down before it locks, then refuses the right password too", async () => {
		/* @info - A fresh username per run: a locked identifier outlives the run by 15 minutes,
		 *  and a leftover lock would make the first attempt answer 429. */
		const target = `flowa.lockme.${Date.now()}`;
		for (let attempt = 1; attempt <= 4; attempt++) {
			const res = await login(target, "wrong-password-1");
			expect(res.status).toBe(401);
		}

		/* @info - The fifth failure carries the longest delay (1000 ms). Loose threshold on
		 * purpose: this asserts the delay exists, not its exact value. */
		const started = Date.now();
		const fifth = await login(target, "wrong-password-1");
		expect(fifth.status).toBe(401);
		expect(Date.now() - started).toBeGreaterThanOrEqual(900);

		const sixth = await login(target, "wrong-password-1");
		expect(sixth.status).toBe(429);

		const withRightPassword = await login(target, "any-password-123");
		expect(withRightPassword.status).toBe(429);
	});

	it("lets a linked guardian clear the lock, and then login works", async () => {
		const linkId = (
			await one(
				`SELECT l.id FROM parent_child_links l
				 JOIN users c ON c.id = l.student_id
				 WHERE c.username = '${CHILD_USERNAME}' AND l.status = 'active'`,
			)
		).id as number;

		/* @info - Lock the child's real username first, so the unlock has something to clear. */
		for (let attempt = 0; attempt < 5; attempt++) {
			await login(CHILD_USERNAME, "wrong-password-2");
		}
		expect((await login(CHILD_USERNAME, "second-password-123")).status).toBe(
			429,
		);

		const unlock = await post(
			`/api/v1/parents/children/${linkId}/unlock`,
			parentToken,
			{},
		);
		expect(unlock.status).toBe(204);

		const afterUnlock = await login(CHILD_USERNAME, "second-password-123");
		expect(afterUnlock.status).toBe(200);
	});
});

describe("the children list", () => {
	it("returns the guardian's own children only", async () => {
		const res = await app.request("/api/v1/parents/children", {
			headers: { Authorization: `Bearer ${parentToken}` },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.data.children).toHaveLength(1);
		expect(body.data.children[0].username).toBe(CHILD_USERNAME);
		expect(body.data.children[0].isPrimary).toBe(true);

		const other = await app.request("/api/v1/parents/children", {
			headers: { Authorization: `Bearer ${otherParentToken}` },
		});
		expect(((await other.json()) as any).data.children).toHaveLength(0);
	});
});

describe("the instructor-only sends (D17, assert-adult)", () => {
	it("passes an adult instructor through with their own address", async () => {
		const audience = assertAdultRecipient(
			{
				id: 1,
				email: "teacher@example.com",
				accountType: "standard",
				dateOfBirth: "1980-01-01",
			},
			"withdrawal",
		);
		expect(audience.verdict).toBe("assert-adult");
		expect(audience.to).toBe("teacher@example.com");
	});

	it("throws for a minor in development and test", async () => {
		expect(() =>
			assertAdultRecipient(
				{
					id: 2,
					email: null,
					accountType: "managed",
					dateOfBirth: "2012-04-09",
				},
				"payment-settlement",
			),
		).toThrow(/audience violation/i);
	});

	it("skips, logs and continues in production, so a payout is never aborted", async () => {
		const previous = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";
		const alerts: string[] = [];
		try {
			const audience = assertAdultRecipient(
				{
					id: 3,
					email: null,
					accountType: "managed",
					dateOfBirth: "2012-04-09",
				},
				"withdrawal",
				(message) => alerts.push(message),
			);
			expect(audience.verdict).toBe("skip");
			expect(audience.to).toBeNull();
			expect(alerts).toHaveLength(1);
			expect(alerts[0]).toContain("withdrawal");
		} finally {
			process.env.NODE_ENV = previous;
		}
	});
});

describe("the child overview", () => {
	it("returns the read model without any child-authored text", async () => {
		const linkId = (
			await one(
				`SELECT l.id FROM parent_child_links l JOIN users c ON c.id = l.student_id
				 WHERE c.username = '${CHILD_USERNAME}' AND l.status = 'active'`,
			)
		).id as number;

		const res = await app.request(
			`/api/v1/parents/children/${linkId}/overview`,
			{
				headers: { Authorization: `Bearer ${parentToken}` },
			},
		);
		expect(res.status).toBe(200);

		const body = (await res.json()) as any;
		expect(body.data.child.username).toBe(CHILD_USERNAME);
		expect(Array.isArray(body.data.courses)).toBe(true);
		expect(body.data.summary.streakDays).toBeGreaterThanOrEqual(0);
		/* @info - D9: the response must not carry a free-text field that could quote the child. */
		const serialized = JSON.stringify(body.data);
		expect(serialized).not.toContain("feedback");
		expect(serialized).not.toContain("selectedAnswer");
	});

	it("answers 404 for another guardian's link", async () => {
		const linkId = (
			await one(
				`SELECT l.id FROM parent_child_links l JOIN users c ON c.id = l.student_id
				 WHERE c.username = '${CHILD_USERNAME}' AND l.status = 'active'`,
			)
		).id as number;

		const res = await app.request(
			`/api/v1/parents/children/${linkId}/overview`,
			{
				headers: { Authorization: `Bearer ${otherParentToken}` },
			},
		);
		expect(res.status).toBe(404);
	});
});

describe("the 18th birthday", () => {
	const ADULT_USERNAME = "flowa.grown";
	let grownLinkId: number;

	beforeAll(async () => {
		/* @info - Creation refuses an adult on purpose, so the fixture is created as a minor and
		 *  then aged: this is the state a real account reaches on its 18th birthday. */
		const res = await createChild(parentToken, {
			firstName: "Grown",
			lastName: "Child",
			username: ADULT_USERNAME,
			dateOfBirth: "2010-06-01",
		});
		grownLinkId = ((await res.json()) as any).data.link.id;
		await sql(
			`UPDATE users SET date_of_birth = (CURRENT_DATE - INTERVAL '18 years')::date
			 WHERE username = '${ADULT_USERNAME}'`,
		);
	});

	it("refuses a password reset for an 18 year old, with a reason", async () => {
		const res = await post(
			`/api/v1/parents/children/${grownLinkId}/reset-password`,
			parentToken,
			{ password: "guardian-cannot-123" },
		);
		expect(res.status).toBe(403);
		expect(((await res.json()) as any).error.message).toMatch(/adult/i);
	});

	it("refuses an unlock for an 18 year old", async () => {
		const res = await post(
			`/api/v1/parents/children/${grownLinkId}/unlock`,
			parentToken,
			{},
		);
		expect(res.status).toBe(403);
	});

	it("still shows the adult in the list, marked as one", async () => {
		const res = await app.request("/api/v1/parents/children", {
			headers: { Authorization: `Bearer ${parentToken}` },
		});
		const body = (await res.json()) as any;
		const grown = body.data.children.find(
			(child: any) => child.username === ADULT_USERNAME,
		);
		expect(grown).toBeTruthy();
		expect(grown.isAdult).toBe(true);
	});

	it("tells the student once, at the next login, and converts the account", async () => {
		const before = await one(
			`SELECT adulthood_notified_at::text AS notified, account_type FROM users WHERE username = '${ADULT_USERNAME}'`,
		);
		expect(before.notified).toBeNull();

		/* @info - The child's password is the one the guardian set at creation, and it still
		 *  works: the student keeps their own credentials until they change them. */
		const first = await login(ADULT_USERNAME, PASSWORD);
		expect(first.status).toBe(200);

		const after = await one(
			`SELECT adulthood_notified_at::text AS notified, account_type FROM users WHERE username = '${ADULT_USERNAME}'`,
		);
		expect(after.notified).not.toBeNull();
		expect(after.account_type).toBe("standard");

		const notices = await sql(
			`SELECT title FROM notifications WHERE user_id = (SELECT id FROM users WHERE username = '${ADULT_USERNAME}')
			 AND metadata->>'kind' = 'adulthood'`,
		);
		expect(notices).toHaveLength(1);

		await login(ADULT_USERNAME, PASSWORD);
		const thenCount = await one(
			`SELECT count(*)::int AS n FROM notifications
			 WHERE user_id = (SELECT id FROM users WHERE username = '${ADULT_USERNAME}')
			 AND metadata->>'kind' = 'adulthood'`,
		);
		expect(thenCount.n).toBe(1);
	});
});

describe("a guardian paying for a child's course", () => {
	const PRICE = 500000;
	let courseId: number;
	let childId: number;
	let strangerStudentId: number;

	const initialize = (token: string, body: Record<string, unknown>) =>
		post("/api/v1/payment/initialize", token, {
			type: "enrollment",
			courseId,
			amount: PRICE,
			...body,
		});
	const paymentsFor = async (payerEmail: string) =>
		(
			await one(
				`SELECT count(*)::int AS n FROM payments WHERE payer_id = (SELECT id FROM users WHERE email = '${payerEmail}')`,
			)
		).n as number;

	beforeAll(async () => {
		const instructorId = await seedUser("Inst", "flowa.instructor@hive.test", {
			role: "instructor",
		});
		const community = await one(
			`INSERT INTO communities (name, slug, owner_id) VALUES ('Flow A', 'flowa-community', ${instructorId}) RETURNING id`,
		);
		courseId = (
			await one(
				`INSERT INTO courses (instructor_id, community_id, title, slug, status, price)
				 VALUES (${instructorId}, ${community.id}, 'Flow A paid', 'flowa-paid-course', 'published', ${PRICE}) RETURNING id`,
			)
		).id;
		/* @info - A fresh budget: the earlier describes spent most of this guardian's 10 children. */
		const created = await createChild(parentToken, {
			username: "flowa.payee",
			firstName: "Payee",
		});
		expect(created.status).toBe(201);
		childId = ((await created.json()) as any).data.child.userId;
		strangerStudentId = (
			await one(`SELECT id FROM users WHERE email = '${STUDENT_EMAIL}'`)
		).id;
	});

	it("refuses a child who is not yours with the same 404 as an unknown id, and starts no payment", async () => {
		const before = await paymentsFor(OTHER_PARENT_EMAIL);
		expect((await initialize(otherParentToken, { studentId: childId })).status).toBe(404);
		expect((await initialize(parentToken, { studentId: strangerStudentId })).status).toBe(404);
		expect((await initialize(parentToken, { studentId: 987654321 })).status).toBe(404);
		expect(await paymentsFor(OTHER_PARENT_EMAIL)).toBe(before);
	});

	it("will not let a student name another student", async () => {
		const res = await initialize(studentToken, { studentId: childId });
		expect(res.status).toBe(404);
	});

	it("takes courses only, never a community, for a child", async () => {
		/* @info - A real, priced community, so the 400 can only come from the guardian guard and not from a missing or free community. */
		const community = await one(
			`UPDATE communities SET price = 1000 WHERE slug = 'flowa-community' RETURNING id`,
		);
		const res = await post("/api/v1/payment/initialize", parentToken, {
			type: "community",
			communityId: community.id,
			amount: 1000,
			studentId: childId,
		});
		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain(
			"A guardian can pay for a child's course only.",
		);
	});

	it("refuses a price that does not match, before the link is even looked at", async () => {
		const res = await initialize(parentToken, { studentId: childId, amount: 1 });
		expect(res.status).toBe(400);
	});

	it("refuses with 409 when the child is already enrolled, before any money moves", async () => {
		await sql(
			`INSERT INTO enrollments (user_id, course_id) VALUES (${childId}, ${courseId})`,
		);
		const before = await paymentsFor(PARENT_EMAIL);
		const res = await initialize(parentToken, { studentId: childId });
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).error.message).toMatch(/already enrolled/i);
		expect(await paymentsFor(PARENT_EMAIL)).toBe(before);
	});
});
