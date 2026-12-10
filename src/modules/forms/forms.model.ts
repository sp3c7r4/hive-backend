import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import { timestamps } from "@/models/timestamps.b.model";
import { users } from "@/modules/user/user.model";
import type { Answers, FormDefinition } from "./forms.types";

export const forms = pgTable(
	TableNames.FORMS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		ownerId: integer("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		slug: varchar("slug", { length: 20 }).notNull(),
		title: varchar("title", { length: 200 }).notNull(),
		description: text("description"),
		coverImageUrl: varchar("cover_image_url", { length: 500 }),
		status: varchar("status", { length: 12 })
			.notNull()
			.$type<"draft" | "published">()
			.default("draft"),
		closesAt: timestamp("closes_at", { withTimezone: true }),
		confirmationMessage: varchar("confirmation_message", { length: 1000 }),
		definition: jsonb("definition").$type<FormDefinition>().notNull(),
		version: integer("version").notNull().default(1),
		responseCount: integer("response_count").notNull().default(0),
		lastResponseAt: timestamp("last_response_at", { withTimezone: true }),
		notifyOwner: boolean("notify_owner").notNull().default(true),
		/* @info - Interactive mode (spec 2026-12-10): one question per screen on the public form. */
		interactive: boolean("interactive").notNull().default(false),
		deletedAt: timestamp("deleted_at", { withTimezone: true }),
		...timestamps,
	},
	(table) => [
		uniqueIndex("uq_forms_slug").on(table.slug),
		index("idx_forms_owner_updated").on(table.ownerId, table.updatedAt),
		check("ck_forms_status", sql`${table.status} IN ('draft', 'published')`),
		check("ck_forms_response_count", sql`${table.responseCount} >= 0`),
	],
);

export const formResponses = pgTable(
	TableNames.FORM_RESPONSES,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		formId: integer("form_id")
			.notNull()
			.references(() => forms.id, { onDelete: "cascade" }),
		answers: jsonb("answers").$type<Answers>().notNull(),
		formVersion: integer("form_version").notNull(),
		submittedAt: timestamp("submitted_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		ipHash: varchar("ip_hash", { length: 64 }),
		idempotencyKey: varchar("idempotency_key", { length: 80 }).notNull(),
		/* @info - D19: SHA-256 hex of the edit token; the token itself is never stored. */
		editTokenHash: varchar("edit_token_hash", { length: 64 }),
		editedAt: timestamp("edited_at", { withTimezone: true }),
	},
	(table) => [
		index("idx_form_responses_form_submitted").on(
			table.formId,
			table.submittedAt,
		),
		uniqueIndex("uq_form_responses_idem").on(
			table.formId,
			table.idempotencyKey,
		),
		uniqueIndex("uq_form_responses_edit_token").on(table.editTokenHash),
	],
);

/* @info - File upload questions (spec 2026-12-10). status: pending (presigned, unverified), ready
 * (verified, may be attached and linked), deleting (waiting for the S3 delete). */
export const formFiles = pgTable(
	TableNames.FORM_FILES,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		publicId: varchar("public_id", { length: 22 }).notNull(),
		formId: integer("form_id")
			.notNull()
			.references(() => forms.id, { onDelete: "cascade" }),
		ownerId: integer("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		fieldId: varchar("field_id", { length: 12 }).notNull(),
		responseId: integer("response_id").references(() => formResponses.id, {
			onDelete: "set null",
		}),
		key: varchar("key", { length: 200 }).notNull(),
		name: varchar("name", { length: 120 }).notNull(),
		sizeBytes: integer("size_bytes").notNull(),
		mime: varchar("mime", { length: 60 }).notNull(),
		status: varchar("status", { length: 10 })
			.notNull()
			.$type<"pending" | "ready" | "deleting">()
			.default("pending"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
	},
	(table) => [
		uniqueIndex("uq_form_files_public_id").on(table.publicId),
		uniqueIndex("uq_form_files_key").on(table.key),
		index("idx_form_files_form_status").on(table.formId, table.status),
		index("idx_form_files_owner_status").on(table.ownerId, table.status),
		index("idx_form_files_response").on(table.responseId),
		index("idx_form_files_status_created").on(table.status, table.createdAt),
		check(
			"ck_form_files_status",
			sql`${table.status} IN ('pending', 'ready', 'deleting')`,
		),
		check("ck_form_files_size", sql`${table.sizeBytes} BETWEEN 1 AND 5242880`),
	],
);

export type Form = typeof forms.$inferSelect;
export type FormResponse = typeof formResponses.$inferSelect;
export type FormFile = typeof formFiles.$inferSelect;
