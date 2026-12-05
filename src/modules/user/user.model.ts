import { relations } from "drizzle-orm";
import {
	boolean,
	date,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	varchar,
} from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import type { IUserPreferences } from "@/interfaces";
import { softDelete } from "@/models/soft-delete.model";
import { timestamps } from "@/models/timestamps.b.model";
import { user_roles } from "./user-role.model";

export const users = pgTable(TableNames.USERS, {
	id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
	firstName: varchar("first_name", { length: 255 }).notNull(),
	lastName: varchar("last_name", { length: 255 }).notNull(),
	/* @info - Nullable since 0045: a guardian-created child has no mailbox and signs in by
	 *         username. Every send site must handle a null address (audienceFor). */
	email: varchar("email", { length: 255 }),
	/** @info - Login handle for a managed child; null for email accounts. Unique on lower(). */
	username: varchar("username", { length: 40 }),
	/** @info - Set from the date of birth at signup. Drives every age rule; never guessed. */
	dateOfBirth: date("date_of_birth"),
	/** @info - 'managed' means a guardian created this account and controls its credentials. */
	accountType: varchar("account_type", { length: 20 })
		.default("standard")
		.notNull(),
	/** @info - Forces a password change after a guardian sets or resets it. */
	mustChangePassword: boolean("must_change_password").default(false).notNull(),
	/** @info - When the student was told they now control the account. Set once by the login
	 *         check, so an 18th birthday is announced once and not on every session. */
	adulthoodNotifiedAt: timestamp("adulthood_notified_at"),
	/** @info - Set when the user unsubscribes from broadcast email (blog announcements). Null
	 *         means they still receive it. Receipts and security email ignore it. */
	marketingEmailsOffAt: timestamp("marketing_emails_off_at"),
	passwordHash: varchar("password_hash", { length: 255 }),
	avatarUrl: varchar("avatar_url", { length: 500 }),
	bio: text("bio"),
	/** @info - Professional headline shown under the name on an instructor's
	 *         profile block (e.g. "Senior AI Research Lead, LagosAI Lab").
	 *         Distinct from user_roles.role, which is the authorisation role. */
	title: varchar("title", { length: 120 }),
	phone: varchar("phone", { length: 50 }),
	phoneVerified: boolean("phone_verified").default(false),
	emailVerified: boolean("email_verified").default(false),
	emailVerifiedAt: timestamp("email_verified_at"),
	lastLoginAt: timestamp("last_login_at"),
	passwordChangedAt: timestamp("password_changed_at"),
	onboarded: boolean("onboarded").default(false),
	preferences: jsonb("preferences")
		.$type<IUserPreferences>()
		.default({
			theme: "system",
			locale: "en-US",
			timezone: "UTC",
			notifications: {
				email: true,
				sms: false,
				whatsapp: false,
				push: true,
			},
		}),
	suspendedAt: timestamp("suspended_at"),
	/** @info - Last verified payout destination (one per instructor). Written
	 *         only by the withdrawal service, which re-resolves the account
	 *         name with Paystack first — never from client input. */
	payoutBankName: varchar("payout_bank_name", { length: 255 }),
	payoutBankCode: varchar("payout_bank_code", { length: 20 }),
	payoutAccountNumber: varchar("payout_account_number", { length: 20 }),
	payoutAccountName: varchar("payout_account_name", { length: 255 }),
	payoutAccountVerifiedAt: timestamp("payout_account_verified_at"),
	...softDelete,
	...timestamps,
});

/* @info - Email uniqueness is CASE-INSENSITIVE: enforced by
 * uq_users_email_lower ON users (lower(email)), created in migration
 * 0020_email_case_insensitive.sql (replaces the old case-sensitive
 * uq_users_email). Code paths must store/lookup lowercase emails. */

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export const usersRelations = relations(users, ({ many }) => ({
	roles: many(user_roles),
}));
