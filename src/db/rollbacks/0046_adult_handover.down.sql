/* @info - Rollback for 0046_adult_handover.sql. Not read by app/migrate.ts (it scans only the
 * .sql files in src/db/migrations), so run it by hand. The notice is a fact that was delivered;
 * dropping the column loses only the record of who was told, nothing else. */

ALTER TABLE "users" DROP COLUMN IF EXISTS "adulthood_notified_at";
