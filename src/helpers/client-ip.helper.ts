import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

/**
 * @info - The address to rate-limit against. Behind our proxy the first
 * `x-forwarded-for` hop is the real client; every later hop is a proxy we run, so
 * it is never the caller. When no header is present (local, or a direct call) the
 * socket address is the honest answer. Deliberately one helper: a second copy of
 * this order is how two limits end up keyed on two different addresses.
 */
export const clientIp = (c: Context): string => {
	const forwarded = c.req.header("x-forwarded-for");
	const first = forwarded?.split(",")[0]?.trim();
	if (first) return first;
	const realIp = c.req.header("x-real-ip");
	if (realIp) return realIp;
	try {
		return getConnInfo(c).remote.address || "unknown";
	} catch {
		return "unknown";
	}
};
