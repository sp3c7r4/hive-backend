/* @info - Rollback for 0050_form_files.sql. Not read by app/migrate.ts; run it by hand.
 * Delete the S3 objects first (select "key" from form_files), or they are orphaned. */

DROP TABLE IF EXISTS "form_files";
