/* @info - Rollback for 0047_email_unsubscribe.sql. Not read by app/migrate.ts; run it by hand.
 * Dropping the column loses who opted out, so broadcast email would reach them again: only run
 * it if the feature is being removed and that is acceptable. */

ALTER TABLE "users" DROP COLUMN IF EXISTS "marketing_emails_off_at";
