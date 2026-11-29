import { Hono } from "hono";
import { ZodEngine } from "@/services";
import { LiveJoinController } from "./live-join.controller";
import {
	joinLiveSessionSchema,
	pollLiveJoinSchema,
} from "./live-session.schema";

/**
 * @info - The guest door (spec 2026-11-29-live-guest-join). Mounted at
 * `/live/join` **before** `liveRouter`, because that router puts
 * `jwt.validateToken` on `*` and these two routes are the only ones in the app a
 * person with no Hive account may reach.
 *
 * The ticket travels in a request body, never a path segment, so it cannot end up
 * in an access log, a referrer or a browser history entry (D16).
 */
export const liveJoinRouter = new Hono({ strict: true });

const zod = ZodEngine.getInstance();
const controller = LiveJoinController.getInstance();

liveJoinRouter.post(
	"/",
	zod.validate.body(joinLiveSessionSchema),
	controller.join,
);
liveJoinRouter.post(
	"/poll",
	zod.validate.body(pollLiveJoinSchema),
	controller.poll,
);
