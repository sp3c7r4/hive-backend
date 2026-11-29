import { z } from "zod";
import { LiveSessionKind } from "@/enums";

/**
 * @info - Body shapes for the standalone-event endpoints (phase 2). These validate
 * shape only: rules that depend on the session itself - the kind being immutable, a
 * link versus a Hive room, who may act - belong to the service, where the row is
 * known.
 */
export const createLiveSessionSchema = z.object({
	kind: z.nativeEnum(LiveSessionKind),
	title: z.string().trim().min(1).max(255),
	description: z.string().max(5000).nullish(),
	startsAt: z.string().min(1).nullish(),
	durationMinutes: z
		.number()
		.int()
		.min(5)
		.max(24 * 60)
		.optional(),
	meetingUrl: z.string().max(1000).nullish(),
	/* @info - The lobby. True (the default) means strangers wait for the host; a
	 * logged-in student never sees this flag's effect. */
	requiresApproval: z.boolean().optional(),
});

/** @info - Mute/unmute body (phase 3). `false` is a real server-side unmute, so the
 *  boolean is the whole request: the API decides what can be acted on, not the client. */
export const muteParticipantSchema = z.object({
	muted: z.boolean(),
});

export const updateLiveSessionSchema = z.object({
	kind: z.nativeEnum(LiveSessionKind).optional(),
	title: z.string().trim().min(1).max(255).optional(),
	description: z.string().max(5000).nullish(),
	startsAt: z.string().nullish(),
	durationMinutes: z
		.number()
		.int()
		.min(5)
		.max(24 * 60)
		.optional(),
	meetingUrl: z.string().max(1000).nullish(),
});

/**
 * @info - The guest door (spec 2026-11-29-live-guest-join). One of two shapes, never
 * both: a room code with a passcode, or an invite token. The union is refused here so
 * the service never has to guess which one was meant.
 */
export const joinLiveSessionSchema = z
	.object({
		code: z
			.string()
			.trim()
			.regex(/^\d{8}$/, "A room code is eight digits.")
			.optional(),
		passcode: z.string().trim().min(4).max(32).optional(),
		invite: z.string().trim().min(20).max(500).optional(),
		name: z.string().trim().min(2).max(60),
		/* @info - A random id the browser keeps in a cookie and localStorage. It lets the host's
		 * "remove" stick to a device, not just to a name: without it a removed guest rejoined as
		 * a brand new guest. Optional so an older frontend keeps working. */
		deviceId: z.string().trim().min(16).max(64).optional(),
	})
	.refine(
		(value) => Boolean(value.invite) || Boolean(value.code && value.passcode),
		{ message: "Enter the room code and passcode, or use an invite link." },
	);

/** @info - The lobby poll. The ticket is opaque to the client. */
export const pollLiveJoinSchema = z.object({
	ticket: z.string().trim().min(20).max(500),
});

/**
 * @info - Who to invite (T6). `userIds` and `emails` may both be sent; the caps are
 * the difference between an invitation and a mailing list.
 */
export const inviteGuestsSchema = z
	.object({
		userIds: z.array(z.number().int().positive()).max(500).optional(),
		emails: z.array(z.string().trim().email()).max(25).optional(),
	})
	.refine(
		(value) => (value.userIds?.length ?? 0) + (value.emails?.length ?? 0) > 0,
		{ message: "Pick at least one person to invite." },
	);
