import type { Context } from "hono";
import { sendSuccessResponse } from "@/helpers";
import { oauthResponsePage } from "@/helpers/auth/oauth.helpers";
import { logger } from "@/utils";
import {
	GoogleDriveMessages,
	GoogleDriveService,
} from "./google-drive.service";

/**
 * @info - The consent runs in a popup the lesson drawer opens, so the callback
 * answers with a page of its own instead of redirecting into the app: the popup
 * says what happened and closes itself, and the drawer is still there behind it.
 */
export class GoogleDriveController {
	private static instance: GoogleDriveController;
	private service: GoogleDriveService;

	static getInstance(): GoogleDriveController {
		if (!this.instance) this.instance = new GoogleDriveController();
		return this.instance;
	}

	private constructor() {
		this.service = GoogleDriveService.getInstance();
	}

	connect = async (c: Context) => {
		const authData = c.get("authData");
		const url = await this.service.connectUrl(
			this.service.authDataOf(authData),
		);
		return sendSuccessResponse(c, {
			message: "Connect Google Drive",
			data: { url },
		});
	};

	callback = async (c: Context) => {
		const code = c.req.query("code");
		const state = c.req.query("state");
		const denied = c.req.query("error");

		if (denied || !code || !state) {
			return c.html(
				oauthResponsePage({
					title: "Google Drive was not connected",
					status: "warning",
					message:
						"Hive did not get permission to read your Drive. Nothing was changed, and you can try again from the lesson editor.",
					payload: null,
					autoCloseMs: 6000,
				}),
				200,
			);
		}

		try {
			const userId = await this.service.consumeState(state);
			const { accountId, tokens } = await this.service.exchangeCode(code);
			await this.service.storeTokens(userId, "instructor", accountId, tokens);
		} catch (error: any) {
			/* @info - The reason goes to the log, never to the page: a Google
			 * response can carry an id token. The page keeps one sentence. */
			logger.error("[GoogleDrive] consent could not be completed", {
				reason: error?.message ?? String(error),
			});
			const expired = String(error?.message ?? "").includes("expired");
			return c.html(
				oauthResponsePage({
					title: "Google Drive was not connected",
					status: "error",
					message: expired
						? "That link was older than ten minutes. Close this window and click Connect Google Drive again."
						: "Google did not accept the request. Close this window and start again from the lesson editor.",
					payload: null,
					autoCloseMs: 8000,
				}),
				error?.statusCode ?? 400,
			);
		}

		return c.html(
			oauthResponsePage({
				title: "Google Drive connected",
				status: "success",
				message:
					"You can now copy a video from Drive into a lesson, or turn a deck into a PDF. Pick a file from the lesson editor.",
				payload: { type: "google-drive-connected" },
				autoCloseMs: 3000,
			}),
			200,
		);
	};

	/**
	 * @info - A short lived access token for the browser Picker. Without it the
	 * client has to run Google's token popup on every pick, which reads as a second
	 * consent screen; with it the picker opens straight to the file list. Scope is
	 * drive.file only, and the token is never logged.
	 */
	pickerToken = async (c: Context) => {
		const authData = c.get("authData");
		const accessToken = await this.service.accessTokenFor(
			this.service.authDataOf(authData),
		);
		return sendSuccessResponse(c, {
			message: "Drive picker token",
			data: { accessToken },
		});
	};

	status = async (c: Context) => {
		const authData = c.get("authData");
		const data = await this.service.status(this.service.authDataOf(authData));
		return sendSuccessResponse(c, { message: "Google Drive status", data });
	};
}
