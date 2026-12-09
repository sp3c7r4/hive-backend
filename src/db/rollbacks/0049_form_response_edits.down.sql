/* @info - Rollback for 0049_form_response_edits.sql. Not read by app/migrate.ts; run it by hand.
 * Dropping the columns invalidates every outstanding edit link; the responses themselves stay. */

DROP INDEX IF EXISTS "uq_form_responses_edit_token";
ALTER TABLE "form_responses" DROP COLUMN IF EXISTS "edited_at";
ALTER TABLE "form_responses" DROP COLUMN IF EXISTS "edit_token_hash";
