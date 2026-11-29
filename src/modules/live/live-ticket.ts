import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "@/config";

/**
 * @info - The guest door's two secrets (spec 2026-11-29-live-guest-join, D16):
 *
 * - an **invite token**, signed over the session id and the passcode version, so a
 *   rotation invalidates every link that was handed out before it;
 * - a **guest ticket**, signed over the session id and the guest row, which is what a
 *   waiting (or admitted) guest polls with.
 *
 * Both are opaque HMAC strings, not JWTs: nothing here is verified by a third party,
 * so a JWT's alg header would only be another thing to get wrong. They carry an
 * expiry because a link in an old email must stop working eventually.
 *
 * Signing uses `LIVE_TICKET_SECRET`, never `ENCRYPTION_KEY`: rotating one key must not
 * silently open the other's secrets.
 */

/** @info - Long enough to cover a scheduled class and a latecomer, short enough that a
 *  forwarded email stops working. */
const TICKET_TTL_SECONDS = 14 * 24 * 60 * 60;

interface InvitePayload {
	s: number;
	v: number;
	e: number;
}

interface GuestTicketPayload {
	s: number;
	g: number;
	e: number;
}

const secret = () => config.livekit.ticketSecret;

const base64url = (value: string): string =>
	Buffer.from(value, "utf8").toString("base64url");

const sign = (body: string): string =>
	createHmac("sha256", secret()).update(body).digest("base64url");

const issue = (payload: object): string => {
	const body = base64url(JSON.stringify(payload));
	return `${body}.${sign(body)}`;
};

/** @info - Returns null rather than throwing: every caller's answer to a bad token is
 *  the same refusal, and a throw here would leak the difference between "wrong
 *  signature" and "expired" through the error handler. */
const verify = <T>(token: string, expiryField = "e"): T | null => {
	const [body, signature] = token.split(".");
	if (!body || !signature) return null;
	const expected = sign(body);
	const given = Buffer.from(signature, "utf8");
	const wanted = Buffer.from(expected, "utf8");
	if (given.length !== wanted.length) return null;
	if (!timingSafeEqual(given, wanted)) return null;
	try {
		const payload = JSON.parse(
			Buffer.from(body, "base64url").toString("utf8"),
		) as Record<string, unknown>;
		const expiry = Number(payload[expiryField]);
		if (!Number.isFinite(expiry) || expiry * 1000 < Date.now()) return null;
		return payload as T;
	} catch {
		return null;
	}
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** @info - The convenience link an invite email carries. `v` is the whole point: a
 *  rotation bumps it and every older link fails verification against the row. */
export const signInviteToken = (
	sessionId: number,
	passcodeVersion: number,
): string =>
	issue({
		s: sessionId,
		v: passcodeVersion,
		e: nowSeconds() + TICKET_TTL_SECONDS,
	} satisfies InvitePayload);

export const verifyInviteToken = (
	token: string,
): { sessionId: number; passcodeVersion: number } | null => {
	const payload = verify<InvitePayload>(token);
	if (!payload) return null;
	const sessionId = Number(payload.s);
	const passcodeVersion = Number(payload.v);
	if (!Number.isInteger(sessionId) || sessionId <= 0) return null;
	if (!Number.isInteger(passcodeVersion) || passcodeVersion <= 0) return null;
	return { sessionId, passcodeVersion };
};

/** @info - What a guest polls with. Tied to one guest row in one session, so it can
 *  never be replayed against another class. */
export const signGuestTicket = (sessionId: number, guestId: number): string =>
	issue({
		s: sessionId,
		g: guestId,
		e: nowSeconds() + TICKET_TTL_SECONDS,
	} satisfies GuestTicketPayload);

export const verifyGuestTicket = (
	token: string,
): { sessionId: number; guestId: number } | null => {
	const payload = verify<GuestTicketPayload>(token);
	if (!payload) return null;
	const sessionId = Number(payload.s);
	const guestId = Number(payload.g);
	if (!Number.isInteger(sessionId) || sessionId <= 0) return null;
	if (!Number.isInteger(guestId) || guestId <= 0) return null;
	return { sessionId, guestId };
};
