import { eq } from "drizzle-orm";
import type { Context, Next } from "hono";
import { StatusCodes } from "http-status-codes";
import { getDb } from "@/db/postgres.db";
import { ageInYears } from "@/helpers/audience.helper";
import { sendErrorResponse } from "@/helpers/response/send-response";
import { users } from "@/modules/user/user.model";
import { ParentMessages } from "./parent.message";
import { ParentService } from "./parent.service";

/**
 * @info - D16: consent to a child's data can only come from an adult, so a guardian must have a
 * date of birth before any parent endpoint answers. 409 with a code rather than 403, because the
 * caller is allowed to act the moment they supply one field, and the client routes on the code.
 *
 * Skipped by the profile read and the date-of-birth write, which live on the user router.
 */
export const requireDateOfBirth = async (c: Context, next: Next) => {
	const userId = Number(c.get("authData")?.id);
	if (!Number.isInteger(userId)) {
		return sendErrorResponse(
			c,
			{ message: "Authentication required." },
			StatusCodes.UNAUTHORIZED,
		);
	}

	const [row] = await getDb()
		.select({ dateOfBirth: users.dateOfBirth })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);

	if (!row?.dateOfBirth) {
		return sendErrorResponse(
			c,
			{
				message: ParentMessages.PROFILE_INCOMPLETE,
				code: "profile_incomplete",
				field: "dateOfBirth",
			},
			StatusCodes.CONFLICT,
		);
	}

	return next();
};

/** @info - The parent role, read from user_roles rather than from the token. */
export const requireParent = async (c: Context, next: Next) => {
	const userId = Number(c.get("authData")?.id);
	await ParentService.getInstance().assertParent(userId);
	return next();
};

/** @info - Exported for tests that need the adult predicate without a request. */
export const adultFromDateOfBirth = (dateOfBirth: string | Date | null) => {
	const age = ageInYears(dateOfBirth);
	return age !== null && age >= 18;
};
