/* @info - The 18th birthday handover (spec 2026-11-29-parent-oversight, "Turning 18").
 *
 * Two things happen when a student turns 18: the guardian loses control of the credentials, and
 * the student is told once that the account is theirs. The first is a check on the child's date
 * of birth, so it needs no column. The second needs to be recorded, or the notice would repeat on
 * every login.
 *
 * Forward only and idempotent. Rollback: src/db/rollbacks/0046_adult_handover.down.sql.
 */

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "adulthood_notified_at" timestamptz;

/* @info - Backfill: an account that is already 18 has already crossed the line, so it must not
 * receive a "you are 18 now" notice for the first time today. Existing adults are marked as
 * notified, which is honest: the old build never had the notice at all. */
UPDATE "users"
SET "adulthood_notified_at" = now()
WHERE "date_of_birth" IS NOT NULL
	AND "date_of_birth" <= (CURRENT_DATE - INTERVAL '18 years')
	AND "adulthood_notified_at" IS NULL;
