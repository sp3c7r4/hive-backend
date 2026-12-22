import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import { users } from "@/modules/user/user.model";

/** @info - Hive Mail (spec 2026-12-22). One row per email an instructor sends. */
export const mailMessages = pgTable(
	TableNames.MAIL_MESSAGES,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		ownerId: integer("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		subject: varchar("subject", { length: 150 }).notNull(),
		bodyHtml: text("body_html").notNull(),
		audienceKind: varchar("audience_kind", { length: 10 })
			.notNull()
			.$type<"community" | "course" | "selected">(),
		audienceRef: integer("audience_ref"),
		audienceLabel: varchar("audience_label", { length: 200 }).notNull(),
		recipientsTotal: integer("recipients_total").notNull(),
		skippedUnsubscribed: integer("skipped_unsubscribed").notNull().default(0),
		skippedOther: integer("skipped_other").notNull().default(0),
		idempotencyKey: varchar("idempotency_key", { length: 80 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		completedAt: timestamp("completed_at", { withTimezone: true }),
	},
	(table) => [
		uniqueIndex("uq_mail_messages_idem").on(
			table.ownerId,
			table.idempotencyKey,
		),
		index("idx_mail_messages_owner_created").on(
			table.ownerId,
			table.createdAt.desc(),
		),
		index("idx_mail_messages_created").on(table.createdAt),
		check(
			"ck_mail_messages_kind",
			sql`${table.audienceKind} IN ('community', 'course', 'selected')`,
		),
	],
);

/** @info - One row per person a message was queued for. Never holds an address. */
export const mailRecipients = pgTable(
	TableNames.MAIL_RECIPIENTS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		messageId: integer("message_id")
			.notNull()
			.references(() => mailMessages.id, { onDelete: "cascade" }),
		userId: integer("user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		status: varchar("status", { length: 8 })
			.notNull()
			.$type<"queued" | "sent" | "failed">()
			.default("queued"),
		reason: varchar("reason", { length: 120 }),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		index("idx_mail_recipients_message_status").on(
			table.messageId,
			table.status,
		),
		uniqueIndex("uq_mail_recipients_message_user").on(
			table.messageId,
			table.userId,
		),
		check(
			"ck_mail_recipients_status",
			sql`${table.status} IN ('queued', 'sent', 'failed')`,
		),
	],
);
