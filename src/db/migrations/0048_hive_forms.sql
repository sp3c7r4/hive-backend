/* @info - Hive Forms: an instructor builds a form and shares a public link; anyone can answer.
 *
 * `definition` holds the sections and fields (ids are client generated, see the spec). `version`
 * rises on every PATCH and is the optimistic lock. `response_count` and `last_response_at` change
 * only inside the submit and delete transactions, so the 2,000 cap cannot be overrun.
 * `form_responses.answers` is keyed by field id, so a renamed question changes only its header.
 *
 * Additive (new tables), forward only, idempotent. Rollback: src/db/rollbacks/0048_hive_forms.down.sql.
 */

CREATE TABLE IF NOT EXISTS "forms" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"owner_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
	"slug" varchar(20) NOT NULL,
	"title" varchar(200) NOT NULL,
	"description" text,
	"cover_image_url" varchar(500),
	"status" varchar(12) NOT NULL DEFAULT 'draft',
	"closes_at" timestamptz,
	"confirmation_message" varchar(1000),
	"definition" jsonb NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"response_count" integer NOT NULL DEFAULT 0,
	"last_response_at" timestamptz,
	"notify_owner" boolean NOT NULL DEFAULT true,
	"created_at" timestamp NOT NULL DEFAULT now(),
	"updated_at" timestamp NOT NULL DEFAULT now(),
	"deleted_at" timestamptz,
	CONSTRAINT "ck_forms_status" CHECK ("status" IN ('draft', 'published')),
	CONSTRAINT "ck_forms_response_count" CHECK ("response_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_forms_slug" ON "forms" ("slug");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_forms_owner_updated" ON "forms" ("owner_id", "updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "form_responses" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"form_id" integer NOT NULL REFERENCES "forms"("id") ON DELETE CASCADE,
	"answers" jsonb NOT NULL,
	"form_version" integer NOT NULL,
	"submitted_at" timestamptz NOT NULL DEFAULT now(),
	"ip_hash" varchar(64),
	"idempotency_key" varchar(80) NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_form_responses_form_submitted" ON "form_responses" ("form_id", "submitted_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_form_responses_idem" ON "form_responses" ("form_id", "idempotency_key");
