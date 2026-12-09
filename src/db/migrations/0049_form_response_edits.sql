/* @info - Hive Forms revision (spec D19): a respondent can edit their own response for 7 days with a
 * one-off token. Only the SHA-256 hash of the token is stored. Both columns are nullable, so
 * rows submitted before this migration simply have no edit link. */
ALTER TABLE "form_responses" ADD COLUMN IF NOT EXISTS "edit_token_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "form_responses" ADD COLUMN IF NOT EXISTS "edited_at" timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_form_responses_edit_token" ON "form_responses" ("edit_token_hash");
