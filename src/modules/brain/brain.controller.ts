import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { BrainChatInput } from "./brain.schema";
import { type BrainEvent, BrainService } from "./brain.service";

/** @info - The one place SSE framing is written, so every frame is `data:` only
 * (never `event:` or `id:`), which is what the client parses. */
const frame = (event: BrainEvent) => `data: ${JSON.stringify(event)}\n\n`;

export class BrainController {
	private static instance: BrainController;
	private readonly service = BrainService.getInstance();

	static getInstance(): BrainController {
		if (!this.instance) this.instance = new BrainController();
		return this.instance;
	}

	/**
	 * @info - POST /instructor/brain/chat
	 *
	 * The guards that can refuse (ownership, rate limit) run before the stream
	 * opens, so a 403 or 429 is a normal JSON envelope the client already reads.
	 * Once the stream is open every failure is an `error` frame, never a status.
	 */
	chat = async (c: Context) => {
		const authData = c.get("authData");
		const input = (await c.req.json()) as BrainChatInput;

		await this.service.assertCourse(Number(authData.id), input.courseId);
		this.service.guardQuestion(input);
		await this.service.spendToken(Number(authData.id));

		c.header("X-Accel-Buffering", "no");
		c.header("Cache-Control", "no-cache, no-transform");
		/* @info - Compression would buffer the frames into one reply and the steps
		 * would arrive with the answer, which is the same as not streaming. */
		c.header("Content-Encoding", "identity");

		return streamSSE(c, async (stream) => {
			let closed = false;
			let ping: ReturnType<typeof setInterval> | null = null;

			/* @info - The client disconnecting must stop the model call: a closed tab
			 * should not spend tokens. */
			const controller = new AbortController();
			stream.onAbort(() => {
				closed = true;
				controller.abort();
				if (ping) clearInterval(ping);
			});

			ping = setInterval(() => {
				if (closed) return;
				stream.write(": ping\n\n").catch(() => {});
			}, 15_000);

			try {
				await this.service.ask(
					Number(authData.id),
					input,
					async (event) => {
						if (closed) return;
						await stream.write(frame(event));
					},
					controller.signal,
				);
			} finally {
				if (ping) clearInterval(ping);
			}
		});
	};
}
