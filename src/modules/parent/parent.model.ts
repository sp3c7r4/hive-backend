import { relations, sql } from "drizzle-orm";
import {
	boolean,
	index,
	integer,
	pgTable,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import { timestamps } from "@/models/timestamps.b.model";
import { users } from "@/modules/user/user.model";

/** @info - Parent-specific profile. Core identity lives in users table. */
export const parentProfiles = pgTable(TableNames.PARENT_PROFILES, {
	id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	...timestamps,
});

/** @info - Links a parent to a child student. Consent evidence lives on the row since 0045. */
export const parentChildLinks = pgTable(
	TableNames.PARENT_CHILD_LINKS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		parentId: integer("parent_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		/** @info - Null while an email invite is still pending */
		studentId: integer("student_id").references(() => users.id, {
			onDelete: "cascade",
		}),
		/** @info - Email used while a pending invite has no account yet */
		linkedEmail: varchar("linked_email", { length: 255 }),
		/** @info - pending | active | revoked, enforced by ck_parent_child_link_status */
		status: varchar("status", { length: 20 }).default("active").notNull(),
		/* @info - Free text ('parent', 'guardian', 'aunt'...). Relationship, not a permission. */
		relationship: varchar("relationship", { length: 30 }),
		/** @info - Exactly one live primary per child (uq_parent_child_primary) */
		isPrimary: boolean("is_primary").default(false).notNull(),
		/** @info - Consent evidence: an active link without this is refused by the database */
		consentGivenAt: timestamp("consent_given_at", { withTimezone: true }),
		/** @info - parent_created | email_approval | link_code */
		consentMethod: varchar("consent_method", { length: 30 }),
		consentPolicyVersion: varchar("consent_policy_version", { length: 20 }),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		revokedBy: integer("revoked_by").references(() => users.id, {
			onDelete: "set null",
		}),
		linkedAt: timestamp("linked_at").defaultNow().notNull(),
	},
	(table) => [
		/* @info - Partial so a revoked link does not block re-linking the same pair */
		uniqueIndex("uq_parent_child_live")
			.on(table.parentId, table.studentId)
			.where(
				sql`${table.studentId} IS NOT NULL AND ${table.status} IN ('pending', 'active')`,
			),
		uniqueIndex("uq_parent_child_pending_email")
			.on(table.parentId, sql`lower(${table.linkedEmail})`)
			.where(sql`${table.studentId} IS NULL AND ${table.status} = 'pending'`),
		uniqueIndex("uq_parent_child_primary")
			.on(table.studentId)
			.where(sql`${table.isPrimary} AND ${table.status} = 'active'`),
		index("idx_parent_child_parent").on(table.parentId),
		index("idx_parent_child_student").on(table.studentId),
		index("idx_parent_child_email").on(table.linkedEmail),
	],
);

export type ParentProfile = typeof parentProfiles.$inferSelect;
export type NewParentProfile = typeof parentProfiles.$inferInsert;
export type ParentChildLink = typeof parentChildLinks.$inferSelect;
export type NewParentChildLink = typeof parentChildLinks.$inferInsert;

/** @info - Relations */
export const parentProfilesRelations = relations(
	parentProfiles,
	({ one, many }) => ({
		user: one(users, {
			fields: [parentProfiles.userId],
			references: [users.id],
		}),
		childLinks: many(parentChildLinks),
	}),
);

export const parentChildLinksRelations = relations(
	parentChildLinks,
	({ one }) => ({
		parent: one(users, {
			fields: [parentChildLinks.parentId],
			references: [users.id],
		}),
		student: one(users, {
			fields: [parentChildLinks.studentId],
			references: [users.id],
		}),
	}),
);
