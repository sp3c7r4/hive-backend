/* @info - Hive Forms file upload question (spec 2026-12-10). One new table, nothing existing is
 * changed. status: pending (presigned, unverified), ready (verified, may be attached and linked),
 * deleting (waiting for the S3 delete). Deleting a form cascades the rows, so the purge deletes the
 * S3 objects first; deleting a response only nulls response_id. */
CREATE TABLE IF NOT EXISTS "form_files" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"public_id" varchar(22) NOT NULL,
	"form_id" integer NOT NULL REFERENCES "forms" ("id") ON DELETE CASCADE,
	"owner_id" integer NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
	"field_id" varchar(12) NOT NULL,
	"response_id" integer REFERENCES "form_responses" ("id") ON DELETE SET NULL,
	"key" varchar(200) NOT NULL,
	"name" varchar(120) NOT NULL,
	"size_bytes" integer NOT NULL,
	"mime" varchar(60) NOT NULL,
	"status" varchar(10) NOT NULL DEFAULT 'pending',
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"confirmed_at" timestamptz,
	CONSTRAINT "ck_form_files_status" CHECK ("status" IN ('pending', 'ready', 'deleting')),
	CONSTRAINT "ck_form_files_size" CHECK ("size_bytes" BETWEEN 1 AND 5242880)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_form_files_public_id" ON "form_files" ("public_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_form_files_key" ON "form_files" ("key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_form_files_form_status" ON "form_files" ("form_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_form_files_owner_status" ON "form_files" ("owner_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_form_files_response" ON "form_files" ("response_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_form_files_status_created" ON "form_files" ("status", "created_at");
