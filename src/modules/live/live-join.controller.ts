import type { Context } from "hono";
import { sendSuccessResponse } from "@/helpers";
import { clientIp } from "@/helpers/client-ip.helper";
import { LiveGuestService } from "./live-guest.service";

/** @info - The two public routes. They carry no `authData`: the IP is the only
 *  identity a stranger has until the host admits them. */
export class LiveJoinController {
	private static instance: LiveJoinController;
	private readonly guests = LiveGuestService.getInstance();

	static getInstance(): LiveJoinController {
		if (!this.instance) this.instance = new LiveJoinController();
		return this.instance;
	}

	/** @info - POST /live/join */
	join = async (c: Context) => {
		const body = await c.req.json<{
			code?: string;
			passcode?: string;
			invite?: string;
			name: string;
		}>();
		/* @info - The schema trims but the raw body is what arrives here, so a pasted
		 * code with a trailing space was refused as a wrong code. */
		const clean = {
			...body,
			code: body.code?.trim(),
			passcode: body.passcode?.trim(),
			invite: body.invite?.trim(),
			name: body.name?.trim(),
		};
		const result = await this.guests.join(clean, clientIp(c));
		return sendSuccessResponse(c, result);
	};

	/** @info - POST /live/join/poll */
	poll = async (c: Context) => {
		const body = await c.req.json<{ ticket: string }>();
		const result = await this.guests.poll(body.ticket);
		return sendSuccessResponse(c, result);
	};
}
