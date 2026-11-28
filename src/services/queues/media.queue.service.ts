import type { Job } from "bullmq";
import { BaseQueueService } from "@/bases";
import { type JobNames, QueueNames } from "@/enums";
import { throwConflictError } from "@/helpers/errors/throw-errors";

export interface MediaJobData {
	lessonId: number;
	/** @info - The base queue keys its own bookkeeping off this field. */
	idempotencyKey?: string;
	ownerId: number;
	/** Drive ingest only. */
	fileId?: string;
	fileName?: string;
	mimeType?: string;
	/** Bytes, read from Drive metadata when the job was created. */
	size?: number;
	/** PPTX convert only. */
	sourceUrl?: string;
}

/** What a job reports while it runs. `percent` is absent when no total is known. */
export interface MediaProgress {
	state:
		| "queued"
		| "downloading"
		| "converting"
		| "uploading"
		| "done"
		| "failed";
	percent?: number;
	message?: string;
}

const ACTIVE_STATES = new Set(["waiting", "active", "delayed", "prioritized"]);

export class MediaQueueService extends BaseQueueService<MediaJobData> {
	private static instance: MediaQueueService;

	static getInstance(): MediaQueueService {
		if (!this.instance) this.instance = new MediaQueueService();
		return this.instance;
	}

	private constructor() {
		super({ queueName: QueueNames.MEDIA, alias: "Media" });
	}

	/**
	 * @info - The id is the dedupe. `lesson:<id>:<kind>` means a second request for
	 * the same lesson collides with the running job, so no query has to look first.
	 */
	enqueue = async (
		kind: JobNames.DRIVE_INGEST | JobNames.PPTX_CONVERT,
		lessonId: number,
		data: MediaJobData,
	) => {
		const jobId = MediaQueueService.jobId(lessonId, kind);
		const existing = await this.getQueue().getJob(jobId);
		if (existing && ACTIVE_STATES.has(await existing.getState())) {
			throwConflictError(`A job is already running for this lesson: ${jobId}`);
		}
		/* @info - A finished job with the same id would block the retry, so it is
		 * cleared first. */
		if (existing) await existing.remove();

		const job = await this.getQueue().add(kind, data, {
			jobId,
			attempts: 2,
			backoff: { type: "fixed", delay: 5_000 },
		});
		return { jobId: job.id ?? jobId };
	};

	static jobId = (
		lessonId: number,
		kind: JobNames.DRIVE_INGEST | JobNames.PPTX_CONVERT,
	) => `lesson:${lessonId}:${kind}`;

	findJob = async (jobId: string): Promise<Job<MediaJobData> | undefined> =>
		this.getQueue().getJob(jobId);

	/** The payload the drawer streams or polls, from the job alone. */
	read = async (job: Job<MediaJobData>) => {
		const state = await job.getState();
		const progress = (job.progress ?? {}) as MediaProgress;
		const mapped: MediaProgress["state"] =
			state === "completed"
				? "done"
				: state === "failed"
					? "failed"
					: (progress.state ?? "queued");

		return {
			jobId: String(job.id),
			state: mapped,
			percent: progress.percent ?? null,
			message:
				state === "failed"
					? (job.failedReason ?? "The job failed.")
					: (progress.message ?? null),
		};
	};
}
