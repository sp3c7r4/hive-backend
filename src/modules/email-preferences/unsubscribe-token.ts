import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "@/config";

/**
 * @info - The token in an Unsubscribe link: the user id and an HMAC of it. It never expires, on
 * purpose, because a link in a two year old email must still work. It can only switch broadcast
 * email off or back on for that one user, so a leaked link has no other power. The "unsub:"
 * prefix keeps these signatures from being valid for any other token signed with the same key.
 */
const sign = (userId: number): string =>
	createHmac("sha256", config.livekit.ticketSecret)
		.update(`unsub:${userId}`)
		.digest("base64url");

export const signUnsubscribeToken = (userId: number): string =>
	`${userId}.${sign(userId)}`;

/** @info - Null for anything malformed or forged, so the caller has one refusal to give. */
export const verifyUnsubscribeToken = (token: string): number | null => {
	const [id, signature] = token.split(".");
	const userId = Number(id);
	if (!signature || !Number.isInteger(userId) || userId <= 0) return null;
	const given = Buffer.from(signature);
	const wanted = Buffer.from(sign(userId));
	return given.length === wanted.length && timingSafeEqual(given, wanted)
		? userId
		: null;
};
