/* @info - Rollback for 0052_hive_mail.sql. Not read by app/migrate.ts; run it by hand.
 * Sent history is lost; emails already delivered are not affected. */

DROP TABLE IF EXISTS "mail_recipients";
DROP TABLE IF EXISTS "mail_messages";
