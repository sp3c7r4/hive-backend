/**
 * @info - Who actually gets the email, as a pure function (D4). Order matters: a person who is
 * skipped is counted once, under the first reason that applies, so the three counts always add
 * up to the number skipped.
 */
export interface Candidate {
	userId: number;
	email: string | null;
	firstName: string;
	/** @info - Deleted account, or not an active member / enrolled student. */
	inactive: boolean;
	verified: boolean;
	unsubscribed: boolean;
}

export interface Skipped {
	unsubscribed: number;
	inactive: number;
	unverified: number;
}

export const classify = (candidates: Candidate[]) => {
	const send: Candidate[] = [];
	const skipped: Skipped = { unsubscribed: 0, inactive: 0, unverified: 0 };
	for (const c of candidates) {
		if (c.inactive) skipped.inactive++;
		else if (!c.email || !c.verified) skipped.unverified++;
		else if (c.unsubscribed) skipped.unsubscribed++;
		else send.push(c);
	}
	return { send, skipped };
};

/** @info - Display name for the From line: no control characters, quotes or angle brackets. */
export const safeSenderName = (first: string, last: string) => {
	const clean = `${first} ${last}`
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001f\u007f<>"\\]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
	return clean || "Your instructor";
};
