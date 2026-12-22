import { lt } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { mailMessages } from "./mail.model";

const DAY = 24 * 60 * 60 * 1000;
export const MAIL_RETENTION_DAYS = 365;

/** @info - D11: bodies are kept a year. Recipient rows go with the message (FK cascade). */
export const purgeMail = async (now = new Date()) => {
	const cutoff = new Date(now.getTime() - MAIL_RETENTION_DAYS * DAY);
	const removed = await getDb()
		.delete(mailMessages)
		.where(lt(mailMessages.createdAt, cutoff))
		.returning({ id: mailMessages.id });
	return { messages: removed.length };
};
