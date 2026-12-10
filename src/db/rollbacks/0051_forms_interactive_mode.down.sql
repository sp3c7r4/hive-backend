/* @info - Rollback for 0051_forms_interactive_mode.sql. Not read by app/migrate.ts; run it by hand.
 * Forms go back to the classic layout; nothing else is lost. */

ALTER TABLE "forms" DROP COLUMN IF EXISTS "interactive";
