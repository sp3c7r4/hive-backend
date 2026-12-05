import { eq } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { throwBadRequestError } from "@/helpers/errors/throw-errors";
import { users } from "@/modules/user/user.model";
import { verifyUnsubscribeToken } from "./unsubscribe-token";

export const UNSUBSCRIBE_INVALID = "This unsubscribe link is not valid.";

export class EmailPreferencesService {
	private static instance: EmailPreferencesService;

	static getInstance(): EmailPreferencesService {
		if (!this.instance) this.instance = new EmailPreferencesService();
		return this.instance;
	}

	private constructor() {}

	/** @info - Idempotent both ways: a mail client may POST the one-click link more than once. */
	setBroadcastEmail = async (token: string, on: boolean): Promise<void> => {
		const userId = verifyUnsubscribeToken(token);
		if (!userId) throwBadRequestError(UNSUBSCRIBE_INVALID);
		await getDb()
			.update(users)
			.set({ marketingEmailsOffAt: on ? null : new Date() })
			.where(eq(users.id, userId!));
	};
}
