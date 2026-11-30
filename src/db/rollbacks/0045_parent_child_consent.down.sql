/* @info - Rollback for 0045_parent_child_consent.sql. NOT read by app/migrate.ts (it scans
 * only the .sql files in src/db/migrations), so run it by hand: `psql "$DATABASE_URL" -f src/db/rollbacks/0045_parent_child_consent.down.sql`.
 *
 * Order matters: the NOT NULL on users.email can only be restored once no managed rows exist,
 * so the first step refuses with a clear message instead of a constraint violation in the
 * middle of the script. Anything still linked is demoted, not deleted, so no child account or
 * history is lost by rolling back the schema.
 */

DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM "users" WHERE "email" IS NULL) THEN
		RAISE EXCEPTION 'Cannot roll back 0045: % users have no email. Give them one (or delete them) first.',
			(SELECT count(*) FROM "users" WHERE "email" IS NULL);
	END IF;
END $$;
--> statement-breakpoint

DROP INDEX IF EXISTS "uq_parent_child_primary";
DROP INDEX IF EXISTS "uq_parent_child_pending_email";
DROP INDEX IF EXISTS "uq_parent_child_live";
CREATE UNIQUE INDEX IF NOT EXISTS "uq_parent_child_link" ON "parent_child_links" ("parent_id", "student_id");
--> statement-breakpoint

ALTER TABLE "parent_child_links" DROP CONSTRAINT IF EXISTS "ck_parent_child_link_consent";
ALTER TABLE "parent_child_links" DROP CONSTRAINT IF EXISTS "ck_parent_child_link_status";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "revoked_by";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "revoked_at";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "consent_policy_version";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "consent_method";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "consent_given_at";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "is_primary";
ALTER TABLE "parent_child_links" DROP COLUMN IF EXISTS "relationship";
--> statement-breakpoint

DROP INDEX IF EXISTS "uq_users_username_lower";
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "ck_users_managed_username";
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "ck_users_account_type";
/* @info - Kept as a column with a default so existing rows survive; only the data goes. */
UPDATE "users" SET "username" = NULL, "must_change_password" = false;
ALTER TABLE "users" DROP COLUMN IF EXISTS "must_change_password";
ALTER TABLE "users" DROP COLUMN IF EXISTS "username";
ALTER TABLE "users" DROP COLUMN IF EXISTS "account_type";
ALTER TABLE "users" DROP COLUMN IF EXISTS "date_of_birth";
ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL;
