/* @info - Guardianship model (spec 2026-11-29-parent-oversight, revision 3).
 *
 * Hive students are children and the guardian is the controlling party, so the schema has to
 * say three things it could not say before: how old an account is (date of birth), that an
 * account was created by a guardian and has no mailbox (account_type, username, nullable
 * email), and what a link actually asserts (relationship, consent evidence, who is primary,
 * revocation).
 *
 * Idempotent and forward only. The rollback lives in src/db/rollbacks/ because the runner
 * reads every *.sql in this directory and would otherwise apply it as a migration.
 *
 * Backfill: existing rows in parent_child_links were written by the old unconsented path, so
 * they are demoted to 'revoked' rather than promoted to 'active'. A real family re-creates
 * the link through Flow A/B/C, which records consent.
 */

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "date_of_birth" date;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "account_type" varchar(20) NOT NULL DEFAULT 'standard';
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "username" varchar(40);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "must_change_password" boolean NOT NULL DEFAULT false;

/* @info - A guardian-created account has no mailbox and signs in by username, so email stops
 * being mandatory. Every email send site must survive a null address (see audienceFor). */
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;
--> statement-breakpoint

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_users_account_type') THEN
		ALTER TABLE "users" ADD CONSTRAINT ck_users_account_type
			CHECK (account_type IN ('standard', 'managed'));
	END IF;
	/* @info - A managed child signs in by username, so one is required. Enforced here rather
	 * than only in the service: a missing username is an account nobody can log into. */
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_users_managed_username') THEN
		ALTER TABLE "users" ADD CONSTRAINT ck_users_managed_username
			CHECK (account_type <> 'managed' OR username IS NOT NULL);
	END IF;
END $$;
--> statement-breakpoint

/* @info - Case-insensitive like the email index (0020), so "Temi" and "temi" are one account. */
CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_username_lower" ON "users" (lower(username)) WHERE username IS NOT NULL;
--> statement-breakpoint

ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "relationship" varchar(30);
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "is_primary" boolean NOT NULL DEFAULT false;
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "consent_given_at" timestamptz;
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "consent_method" varchar(30);
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "consent_policy_version" varchar(20);
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "revoked_at" timestamptz;
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "revoked_by" integer REFERENCES "users"("id") ON DELETE SET NULL;
--> statement-breakpoint

UPDATE "parent_child_links" SET "status" = 'revoked', "revoked_at" = now() WHERE "status" <> 'revoked';
--> statement-breakpoint

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_parent_child_link_status') THEN
		ALTER TABLE "parent_child_links" ADD CONSTRAINT ck_parent_child_link_status
			CHECK (status IN ('pending', 'active', 'revoked'));
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_parent_child_link_consent') THEN
		/* @info - An active link with no evidence is exactly what the old code wrote, so the
		 * database refuses it from now on (NDPA 2023 requires recorded consent). */
		ALTER TABLE "parent_child_links" ADD CONSTRAINT ck_parent_child_link_consent
			CHECK (status <> 'active' OR consent_given_at IS NOT NULL);
	END IF;
END $$;
--> statement-breakpoint

/* @info - The old index was on (parent_id, student_id) and Postgres treats NULLs as distinct,
 * so one guardian could insert unlimited duplicate pending rows for the same address. */
DROP INDEX IF EXISTS "uq_parent_child_link";

CREATE UNIQUE INDEX IF NOT EXISTS "uq_parent_child_live" ON "parent_child_links" ("parent_id", "student_id")
	WHERE "student_id" IS NOT NULL AND "status" IN ('pending', 'active');
CREATE UNIQUE INDEX IF NOT EXISTS "uq_parent_child_pending_email" ON "parent_child_links" ("parent_id", lower("linked_email"))
	WHERE "student_id" IS NULL AND "status" = 'pending';
/* @info - Exactly one primary guardian per child while the link is live. */
CREATE UNIQUE INDEX IF NOT EXISTS "uq_parent_child_primary" ON "parent_child_links" ("student_id")
	WHERE "is_primary" AND "status" = 'active';
