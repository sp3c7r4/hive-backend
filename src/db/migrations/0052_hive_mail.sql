/* @info - Hive Mail (spec 2026-12-22). Two new tables, nothing existing is changed. A message is one email an
 * instructor sends to a community, a course or selected members; a recipient row is one person it was queued
 * for. The 24 hour send limits are counted from these tables, so there is no counter to drift. */
CREATE TABLE IF NOT EXISTS "mail_messages" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"owner_id" integer NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
	"subject" varchar(150) NOT NULL,
	"body_html" text NOT NULL,
	"audience_kind" varchar(10) NOT NULL,
	"audience_ref" integer,
	"audience_label" varchar(200) NOT NULL,
	"recipients_total" integer NOT NULL,
	"skipped_unsubscribed" integer NOT NULL DEFAULT 0,
	"skipped_other" integer NOT NULL DEFAULT 0,
	"idempotency_key" varchar(80) NOT NULL,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"completed_at" timestamptz,
	CONSTRAINT "ck_mail_messages_kind" CHECK ("audience_kind" IN ('community', 'course', 'selected'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mail_messages_idem" ON "mail_messages" ("owner_id", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mail_messages_owner_created" ON "mail_messages" ("owner_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mail_messages_created" ON "mail_messages" ("created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mail_recipients" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"message_id" integer NOT NULL REFERENCES "mail_messages" ("id") ON DELETE CASCADE,
	"user_id" integer REFERENCES "users" ("id") ON DELETE SET NULL,
	"status" varchar(8) NOT NULL DEFAULT 'queued',
	"reason" varchar(120),
	"updated_at" timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT "ck_mail_recipients_status" CHECK ("status" IN ('queued', 'sent', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mail_recipients_message_status" ON "mail_recipients" ("message_id", "status");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mail_recipients_message_user" ON "mail_recipients" ("message_id", "user_id");
