import {
	index,
	integer,
	pgEnum,
	pgTable,
	timestamp,
	varchar,
} from "drizzle-orm/pg-core";
import { LiveGuestStatus, TableNames } from "@/enums";

/** @info - Mirrors the enum created by migration 0044. Kept beside the table it
 * belongs to, like `liveRecordingStatusEnum`, so the two cannot drift. */
export const liveGuestStatusEnum = pgEnum(
	"live_guest_status",
	Object.values(LiveGuestStatus) as [string, ...string[]],
);

/**
 * @info - One row per person who came through the public join page. A guest has no
 * `users` row on purpose: the row is the identity the LiveKit token is minted
 * against (`guest-<id>`), and deleting its session deletes it. `session_id` is a
 * plain integer for the same circular-import reason `live_sessions` uses plain
 * integers; the foreign key is in migration 0044.
 */
export const liveSessionGuests = pgTable(
	TableNames.LIVE_SESSION_GUESTS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		sessionId: integer("session_id").notNull(),
		displayName: varchar("display_name", { length: 60 }).notNull(),
		status: liveGuestStatusEnum("status").default("waiting").notNull(),
		decidedAt: timestamp("decided_at", { withTimezone: true }),
		decidedBy: integer("decided_by"),
		/* @info - Every lobby poll touches this. The host's list hides a guest whose
		 * row is older than 30 seconds, so a closed tab leaves the queue. */
		lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_live_session_guests_lobby").on(table.sessionId, table.status),
	],
);

export type LiveGuest = typeof liveSessionGuests.$inferSelect;
export type NewLiveGuest = typeof liveSessionGuests.$inferInsert;
