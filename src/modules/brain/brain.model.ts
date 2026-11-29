/**
 * @info - What instructors ask Brain, and what it answered, so a poor answer can
 * be traced and the prompt tuned. Append only: nothing reads it back into an
 * answer, and it is deleted with the instructor's account.
 */
import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { TableNames } from "@/enums";
import { courses } from "@/modules/courses/course.model";
import { users } from "@/modules/user/user.model";

export const aiBrainLogs = pgTable(
	TableNames.AI_BRAIN_LOGS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		instructorId: integer("instructor_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		courseId: integer("course_id").references(() => courses.id, {
			onDelete: "set null",
		}),
		question: text("question").notNull(),
		answer: text("answer"),
		/* @info - `text[]`, not jsonb: it is a flat list of tool names and the
		 * column stays readable in psql when someone is checking quality. */
		toolsUsed: text("tools_used").array().notNull().default([]),
		createdAt: timestamp("created_at").defaultNow().notNull(),
	},
	(table) => [
		index("idx_ai_brain_logs_instructor").on(
			table.instructorId,
			table.createdAt,
		),
	],
);

export type AiBrainLog = typeof aiBrainLogs.$inferSelect;
export type NewAiBrainLog = typeof aiBrainLogs.$inferInsert;
