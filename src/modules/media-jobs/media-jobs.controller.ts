import type { Context } from "hono";
import { sendSuccessResponse } from "@/helpers";
import { MediaQueueService } from "@/services/queues/media.queue.service";
import { MediaJobMessages } from "./media-jobs.message";
import { MediaJobService } from "./media-jobs.service";

export class MediaJobController {
	private static instance: MediaJobController;
	private service: MediaJobService;

	static getInstance(): MediaJobController {
		if (!this.instance) this.instance = new MediaJobController();
		return this.instance;
	}

	private constructor() {
		this.service = MediaJobService.getInstance();
	}

	driveSource = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const { fileId } = await c.req.json();
		const data = await this.service.startDriveIngest(
			lessonId,
			fileId,
			authData,
		);
		return sendSuccessResponse(c, { message: MediaJobMessages.STARTED, data });
	};

	convertDeck = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.startPptxConvert(lessonId, authData);
		return sendSuccessResponse(c, {
			message: MediaJobMessages.CONVERT_STARTED,
			data,
		});
	};

	status = async (c: Context) => {
		const authData = c.get("authData");
		const jobId = c.req.param("id") as string;
		const data = await this.service.status(jobId, authData);
		return sendSuccessResponse(c, { message: MediaJobMessages.STATUS, data });
	};

	/**
	 * @info - Server-side polling of the job, not a pub/sub channel: the job already
	 * lives in Redis, and one second is finer than a person can watch a bar.
	 */
	stream = async (c: Context) => {
		const authData = c.get("authData");
		const jobId = c.req.param("id") as string;
		await this.service.status(jobId, authData);

		const queue = MediaQueueService.getInstance();
		const encoder = new TextEncoder();
		let timer: ReturnType<typeof setInterval> | null = null;

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				let last = "";
				let ticks = 0;

				const push = async () => {
					ticks += 1;
					const job = await queue.findJob(jobId);
					if (!job) {
						controller.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({ jobId, state: "failed", percent: null, message: MediaJobMessages.JOB_NOT_FOUND })}\n\n`,
							),
						);
						controller.close();
						if (timer) clearInterval(timer);
						return;
					}

					const payload = await queue.read(job);
					const encoded = JSON.stringify(payload);
					if (encoded !== last) {
						last = encoded;
						controller.enqueue(encoder.encode(`data: ${encoded}\n\n`));
					}

					/* @info - Ten minutes is past any ingest we allow (a 5 GB transfer
					 * at 1 MB/s), so the stream ends rather than hanging forever. */
					if (
						payload.state === "done" ||
						payload.state === "failed" ||
						ticks > 600
					) {
						controller.close();
						if (timer) clearInterval(timer);
					}
				};

				timer = setInterval(() => {
					void push().catch(() => {
						if (timer) clearInterval(timer);
					});
				}, 1_000);
				void push();
			},
			cancel() {
				if (timer) clearInterval(timer);
			},
		});

		return c.body(stream, 200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
			Connection: "keep-alive",
		});
	};
}
