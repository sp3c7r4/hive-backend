import { Hono } from "hono";
import { sendSuccessResponse } from "@/helpers";
import { EmailPreferencesService } from "./email-preferences.service";

const service = EmailPreferencesService.getInstance();

/**
 * @info - Mounted at /email. Public on purpose, no JWT: the person clicking an Unsubscribe link
 * is often not signed in, and the signed token in the path is the proof. POST only, because
 * mail scanners GET links and must not unsubscribe anyone; RFC 8058 one-click mail clients POST
 * to this same URL, so the body is ignored.
 */
export const emailPreferencesRouter = new Hono({ strict: true });

emailPreferencesRouter.post("/unsubscribe/:token", async (c) => {
	await service.setBroadcastEmail(c.req.param("token"), false);
	return sendSuccessResponse(c, { unsubscribed: true });
});

emailPreferencesRouter.post("/resubscribe/:token", async (c) => {
	await service.setBroadcastEmail(c.req.param("token"), true);
	return sendSuccessResponse(c, { unsubscribed: false });
});
