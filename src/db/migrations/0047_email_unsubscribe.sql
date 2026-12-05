/* @info - One-click unsubscribe for broadcast email (the blog announcement today).
 *
 * A single nullable timestamp: NULL means "send", a value means "the user opted out of broadcast
 * email at this time". Receipts, password resets and verification codes ignore it on purpose.
 * Additive, so the backend can deploy before the frontend page that sets it.
 *
 * Forward only and idempotent. Rollback: src/db/rollbacks/0047_email_unsubscribe.down.sql.
 */

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "marketing_emails_off_at" timestamptz;
