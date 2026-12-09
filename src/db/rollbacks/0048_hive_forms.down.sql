/* @info - Rollback for 0048_hive_forms.sql. Not read by app/migrate.ts; run it by hand.
 * Dropping the tables deletes every form and every response, so only run it if the feature is
 * being removed and that data is no longer needed. */

DROP TABLE IF EXISTS "form_responses";
DROP TABLE IF EXISTS "forms";
