import { config } from "@/config";
import { serviceLogger } from "@/utils/logger";

const log = serviceLogger("BlogRevalidate");

/**
 * @info - Asks the frontend to drop its cached /blog pages. Never throws and never waits long:
 * a failed call only means readers see the old page until its 5 minute expiry, which must not
 * fail a publish.
 */
export const revalidateBlog = async (slug: string): Promise<void> => {
	const secret = config.revalidateSecret;
	if (!secret) {
		log.warn("REVALIDATE_SECRET is not set, blog cache not cleared");
		return;
	}
	try {
		const res = await fetch(`${config.siteUrl}/api/revalidate`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-revalidate-secret": secret,
			},
			body: JSON.stringify({ slug }),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) log.warn("Blog cache refresh refused", { status: res.status });
	} catch (error) {
		log.warn("Blog cache refresh failed", {
			message: error instanceof Error ? error.message : "unknown",
		});
	}
};
