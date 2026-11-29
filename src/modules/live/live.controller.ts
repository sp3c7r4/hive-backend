import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendSuccessResponse } from "@/helpers";
import { throwBadRequestError } from "@/helpers/errors/throw-errors";
import { LiveService } from "./live.service";
import type { RecordingUrlPurpose } from "./live-recording.service";
import type { CommunitySessionScope } from "./live-session.service";

/** @info - Session ids arrive as path params, so guard the Number() coercion. */
const parseSessionId = (c: Context): number => {
	const sessionId = Number(c.req.param("sessionId"));
	if (!Number.isInteger(sessionId) || sessionId <= 0) {
		throwBadRequestError("Invalid session id.");
	}
	return sessionId;
};

/** @info - Guest ids arrive the same way, so the same guard applies. */
const parseGuestId = (c: Context): number => {
	const guestId = Number(c.req.param("guestId"));
	if (!Number.isInteger(guestId) || guestId <= 0) {
		throwBadRequestError("Invalid guest id.");
	}
	return guestId;
};

/** @info - Same for a community id (standalone events). */
const parseCommunityId = (c: Context): number => {
	const communityId = Number(c.req.param("communityId"));
	if (!Number.isInteger(communityId) || communityId <= 0) {
		throwBadRequestError("Invalid community id.");
	}
	return communityId;
};

/** @info - Participant identities are `user-<id>`. The API treats them as opaque, but
 *  one of them becomes a Redis hash field, so bound it rather than accepting anything. */
const parseIdentity = (c: Context): string => {
	const identity = c.req.param("identity") ?? "";
	if (!identity || identity.length > 64) {
		throwBadRequestError("Invalid participant identity.");
	}
	return identity;
};

export class LiveController {
	private static instance: LiveController;
	private readonly service = LiveService.getInstance();

	static getInstance(): LiveController {
		if (!this.instance) this.instance = new LiveController();
		return this.instance;
	}

	/** @info - GET /live/sessions/:sessionId */
	getSession = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.getSession(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/token */
	liveToken = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.issueToken(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/go-live */
	goLive = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.goLive(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/end-live */
	endLive = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.endLive(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/recording/start */
	startRecording = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.startRecording(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/recording/stop */
	stopRecording = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.stopRecording(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - GET /live/sessions/:sessionId/recording/url?purpose=play|download|share */
	recordingUrl = async (c: Context) => {
		const authData = c.get("authData");
		/* @info - Anything unrecognised is `play`, the least privileged of the three: a typo
		 * must not mint a link with a download's disposition or a share link's seven days. */
		const asked = c.req.query("purpose");
		const purpose: RecordingUrlPurpose =
			asked === "download" || asked === "share" ? asked : "play";
		const result = await this.service.recordingUrl(
			authData,
			parseSessionId(c),
			purpose,
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - DELETE /live/sessions/:sessionId/recording */
	deleteRecording = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.deleteRecording(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - GET /live/sessions/:sessionId/guests */
	listGuests = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.listGuests(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/guests/:guestId/admit */
	admitGuest = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.admitGuest(
			authData,
			parseSessionId(c),
			parseGuestId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/guests/:guestId/deny */
	denyGuest = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.denyGuest(
			authData,
			parseSessionId(c),
			parseGuestId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/invites */
	sendInvites = async (c: Context) => {
		const authData = c.get("authData");
		const body = await c.req.json<{ userIds?: number[]; emails?: string[] }>();
		const result = await this.service.sendInvites(
			authData,
			parseSessionId(c),
			body,
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - GET /live/sessions/:sessionId/join-details */
	joinDetails = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.joinDetails(authData, parseSessionId(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/passcode/rotate */
	rotatePasscode = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.rotatePasscode(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - GET /live/communities/:communityId/sessions?scope=upcoming|past */
	listCommunitySessions = async (c: Context) => {
		const authData = c.get("authData");
		const scope = (c.req.query("scope") ?? "upcoming") as CommunitySessionScope;
		const result = await this.service.listCommunitySessions(
			authData,
			parseCommunityId(c),
			scope,
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/communities/:communityId/sessions */
	createSession = async (c: Context) => {
		const authData = c.get("authData");
		const body = await c.req.json();
		const result = await this.service.createSession(
			authData,
			parseCommunityId(c),
			body,
		);
		return sendSuccessResponse(c, result, StatusCodes.CREATED);
	};

	/** @info - PATCH /live/sessions/:sessionId */
	updateSession = async (c: Context) => {
		const authData = c.get("authData");
		const body = await c.req.json();
		const result = await this.service.updateSession(
			authData,
			parseSessionId(c),
			body,
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/cancel */
	cancelSession = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.cancelSession(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - DELETE /live/sessions/:sessionId */
	deleteSession = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.deleteSession(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/participants/:identity/mute */
	muteParticipant = async (c: Context) => {
		const authData = c.get("authData");
		const body = (await c.req.json()) as { muted: boolean };
		const result = await this.service.muteParticipant(
			authData,
			parseSessionId(c),
			parseIdentity(c),
			body.muted,
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/participants/:identity/remove */
	removeParticipant = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.removeParticipant(
			authData,
			parseSessionId(c),
			parseIdentity(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/sessions/:sessionId/participants/:identity/readmit */
	readmitParticipant = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.readmitParticipant(
			authData,
			parseSessionId(c),
			parseIdentity(c),
		);
		return sendSuccessResponse(c, result);
	};

	/** @info - GET /live/sessions/:sessionId/participants/removed */
	listRemovedParticipants = async (c: Context) => {
		const authData = c.get("authData");
		const result = await this.service.listRemovedParticipants(
			authData,
			parseSessionId(c),
		);
		return sendSuccessResponse(c, result);
	};
}
