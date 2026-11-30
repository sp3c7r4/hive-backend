import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { parentChildLinks } from "@/modules/parent/parent.model";
import { users } from "@/modules/user/user.model";

/**
 * @info - Email is an audience, not an address (spec D17). A guardian-created child has no
 * mailbox and must never be sent a message built for them, but some messages only carry facts
 * an adult also needs (a live class time, a published announcement) and some carry the child's
 * own words (feedback, an answer, a message body).
 */
export type AudienceVerdict =
	| "forward"
	| "redacted-forward"
	| "skip"
	| "assert-adult";

export interface Audience {
	verdict: AudienceVerdict;
	/** @info - The address to send to, or null when the verdict is skip or assert-adult. */
	to: string | null;
	/** @info - True when the template must render the guardian variant (no child text). */
	redacted: boolean;
}

export const ageInYears = (
	dateOfBirth: string | Date | null,
): number | null => {
	if (!dateOfBirth) return null;
	const dob = new Date(dateOfBirth);
	if (Number.isNaN(dob.getTime())) return null;
	const now = new Date();
	let age = now.getUTCFullYear() - dob.getUTCFullYear();
	const month = now.getUTCMonth() - dob.getUTCMonth();
	if (month < 0 || (month === 0 && now.getUTCDate() < dob.getUTCDate())) age--;
	return age;
};

export const isMinor = (dateOfBirth: string | Date | null): boolean => {
	const age = ageInYears(dateOfBirth);
	/* @info - An unknown age is not a minor: the date of birth gate forces a date before any
	 * endpoint that could send something is reachable. */
	return age !== null && age < 18;
};

/** @info - True when the user is 18 or over. An unknown date is never an adult. */
export const isAdult = (dateOfBirth: string | Date | null): boolean => {
	const age = ageInYears(dateOfBirth);
	return age !== null && age >= 18;
};

/**
 * @info - "Managed" ends at 18: a guardian-created account stops being a child's account the
 * moment its owner is an adult, even though the column still says managed. Trusting the column
 * alone would keep forwarding a grown student's mail and keep resetting their password.
 */
export const isManagedChild = (user: {
	accountType?: string | null;
	dateOfBirth?: string | Date | null;
}) => {
	if (user.accountType !== "managed") return false;
	/* @info - A managed account always has a date of birth (the create flow requires one), so a
	 * missing date is a data fault; treating it as managed keeps the stricter behaviour. */
	if (!user.dateOfBirth) return true;
	return !isAdult(user.dateOfBirth);
};

/** @info - Primary guardian's address for a child, or null when there is none. */
export const primaryGuardianEmail = async (
	childId: number,
): Promise<string | null> => {
	const db = getDb();
	const rows = await db
		.select({ email: users.email })
		.from(parentChildLinks)
		.innerJoin(users, eq(users.id, parentChildLinks.parentId))
		.where(
			and(
				eq(parentChildLinks.studentId, childId),
				eq(parentChildLinks.status, "active"),
				eq(parentChildLinks.isPrimary, true),
			),
		)
		.limit(1);
	return rows[0]?.email ?? null;
};

/**
 * @info - An instructor-only send (a withdrawal, a settlement) must never resolve to a child.
 * Throwing here is right in development and test: it is a programming error. In production it
 * must not abort the surrounding money transaction, so the send is skipped, the event is logged
 * at error level with the send site, and the caller continues.
 */
export const assertAdultRecipient = (
	user: {
		id: number;
		email?: string | null;
		accountType?: string | null;
		dateOfBirth?: string | Date | null;
	},
	site: string,
	onAlert?: (message: string) => void,
): Audience => {
	const child = isManagedChild(user);
	if (!child) {
		return { verdict: "assert-adult", to: user.email ?? null, redacted: false };
	}

	const message = `audience violation: ${site} tried to email a minor (user ${user.id})`;
	if (process.env.NODE_ENV === "production") {
		/* @info - Never throw out of a payout path because of an email. */
		onAlert?.(message);
		return { verdict: "skip", to: null, redacted: false };
	}
	throw new Error(message);
};
