import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { mailMessages, mailRecipients } from "./mail.model";

/**
 * @info - Called by the email worker after a Hive Mail job. Kept out of mail.service.ts so the
 * worker does not import the queue it is consuming. The reason is a fixed short phrase: never an
 * address, never a provider response body.
 */
export const markMailRecipient = async (
	recipientId: number,
	status: "sent" | "failed",
	reason?: string,
) => {
	const db = getDb();
	const [row] = await db
		.update(mailRecipients)
		.set({ status, reason: reason ?? null, updatedAt: new Date() })
		.where(
			and(
				eq(mailRecipients.id, recipientId),
				eq(mailRecipients.status, "queued"),
			),
		)
		.returning({ messageId: mailRecipients.messageId });
	if (!row) return;
	await db
		.update(mailMessages)
		.set({ completedAt: new Date() })
		.where(
			and(
				eq(mailMessages.id, row.messageId),
				sql`NOT EXISTS (SELECT 1 FROM ${mailRecipients} WHERE ${mailRecipients.messageId} = ${row.messageId} AND ${mailRecipients.status} = 'queued')`,
			),
		);
};
