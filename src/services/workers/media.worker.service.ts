import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Job } from "bullmq";
import { BaseWorkerService } from "@/bases";
import { JobNames, QueueNames } from "@/enums";
import { GoogleDriveService } from "@/modules/google-drive";
import { MediaJobMessages } from "@/modules/media-jobs/media-jobs.message";
import { MediaJobService } from "@/modules/media-jobs/media-jobs.service";
import type {
	MediaJobData,
	MediaProgress,
} from "@/services/queues/media.queue.service";
import { StorageService } from "@/services/storage.service";
import { logger } from "@/utils";

/** @info - LibreOffice lives beside the worker (the converter container), never on
 *  the API host, so a bad deck kills a container instead of the API. */
const SOFFICE = process.env.SOFFICE_BIN ?? "soffice";

const extOf = (name: string, mimeType?: string) => {
	const ext = name.includes(".") ? (name.split(".").pop() ?? "mp4") : "";
	if (ext && /^[a-z0-9]{2,5}$/i.test(ext)) return ext.toLowerCase();
	return mimeType?.split("/").pop()?.replace("quicktime", "mov") ?? "mp4";
};

export class MediaWorkerService extends BaseWorkerService<MediaJobData> {
	private static instance: MediaWorkerService;

	private readonly drive = GoogleDriveService.getInstance();
	private readonly storage = StorageService.getInstance();
	private readonly media = MediaJobService.getInstance();

	static getInstance() {
		if (!this.instance) this.instance = new MediaWorkerService();
		return this.instance;
	}

	private constructor() {
		/* @info - One at a time: a transfer is ~1 MB/s and a deck conversion pins a
		 * core. Two concurrent ingests would only fight for the same pipe. */
		super({
			queueName: QueueNames.MEDIA,
			alias: "MediaWorker",
			concurrency: 1,
		});
	}

	protected async process(job: Job<MediaJobData>) {
		try {
			if (job.name === JobNames.DRIVE_INGEST) return await this.ingest(job);
			if (job.name === JobNames.PPTX_CONVERT) return await this.convert(job);
			logger.warn(`[MediaWorker] Unknown job ${job.name}`);
		} catch (error: any) {
			/* @info - The lesson keeps its previous media; only the marker goes, so the
			 * drawer stops saying "Processing" after a failure that outlived Redis. */
			await this.media.clearJob(job.data.lessonId, String(job.id));
			throw error;
		}
	}

	private progress = async (job: Job<MediaJobData>, value: MediaProgress) => {
		await job.updateProgress(value);
	};

	private ingest = async (job: Job<MediaJobData>) => {
		const { lessonId, ownerId, fileId, fileName, mimeType } = job.data;
		const jobId = String(job.id);

		await this.progress(job, { state: "downloading", percent: 0 });
		const token = await this.drive.accessTokenFor(ownerId);
		/* @info - `identity` stops Drive compressing the reply. A gzipped body
		 * arrives chunked with no content-length, and a PutObject told
		 * "Content-Length: 0" is refused with IncompleteBody only after the whole
		 * file has crossed the wire. */
		const response = await this.drive
			.driveFor(token)
			.files.get(
				{ fileId: fileId as string, alt: "media" },
				{ responseType: "stream", headers: { "Accept-Encoding": "identity" } },
			);

		const body = response.data as unknown as Readable;
		const total = Number(
			response.headers?.["content-length"] ?? job.data.size ?? 0,
		);
		if (!total) {
			throw new Error(
				"Hive could not tell how large that video is, so the copy was not started.",
			);
		}

		/* @info - Drive can stop sending mid-file and never close the stream, which
		 * left the bar on one percent until a person gave up. Ninety seconds with no
		 * new bytes fails the job with something the instructor can act on. */
		let idleTimer: ReturnType<typeof setTimeout> | null = null;
		let stalled = false;
		const armIdleTimer = () => {
			if (stalled) return;
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => {
				stalled = true;
				body.destroy(
					new Error(
						"Google Drive stopped sending data. Nothing was changed; try again.",
					),
				);
			}, 90_000);
		};
		armIdleTimer();
		body.on("end", () => {
			if (idleTimer) clearTimeout(idleTimer);
		});
		/* @info - Colons are legal in a key but awkward in a URL path, so the key
		 * uses the job id with dashes. */
		const key = `${this.media.deployEnv}/drive/${fileId}-${jobId.replace(/:/g, "-")}.${extOf(fileName ?? "", mimeType)}`;

		await this.progress(job, { state: "uploading", percent: 0 });
		/* @info - One Redis write per percent is already 100 writes for a lecture;
		 * a write per chunk stalled the source long enough that S3 gave up with
		 * IncompleteBody. Progress is also throttled to twice a second. */
		let lastPercent = -1;
		let lastWrite = 0;
		await this.storage.uploadStream({
			key,
			body,
			contentType: mimeType || "video/mp4",
			contentLength: total,
			onProgress: (sent) => {
				if (stalled) return;
				armIdleTimer();
				const percent = Math.min(99, Math.floor((sent / total) * 100));
				const now = Date.now();
				if (percent === lastPercent && now - lastWrite < 2_000) return;
				lastPercent = percent;
				lastWrite = now;
				void job.updateProgress({ state: "uploading", percent });
			},
		});

		if (idleTimer) clearTimeout(idleTimer);
		await this.media.finishDrive(lessonId, jobId, this.storage.publicUrl(key));
		await this.progress(job, { state: "done", percent: 100 });
	};

	private convert = async (job: Job<MediaJobData>) => {
		const { lessonId, sourceUrl } = job.data;
		const jobId = String(job.id);
		const dir = await mkdtemp(join(tmpdir(), "hive-deck-"));

		try {
			await this.progress(job, { state: "downloading", percent: 5 });
			const download = await fetch(sourceUrl as string);
			if (!download.ok || !download.body) {
				throw new Error(MediaJobMessages.CONVERT_FAILED);
			}
			const disk = join(dir, "deck.pptx");
			const file = createWriteStream(disk);
			await new Promise<void>((resolve, reject) => {
				Readable.fromWeb(download.body as any)
					.pipe(file)
					.on("finish", () => resolve())
					.on("error", reject);
			});

			await this.progress(job, { state: "converting", percent: 30 });
			await this.soffice(dir, disk);

			await this.progress(job, { state: "uploading", percent: 70 });
			const pdf = await readFile(join(dir, "deck.pdf"));
			const { size } = await stat(join(dir, "deck.pdf"));
			const key = `${this.media.deployEnv}/slides/${jobId}.pdf`;

			await this.storage.upload({
				key,
				body: pdf,
				contentType: "application/pdf",
			});
			logger.info(`[MediaWorker] Converted deck ${jobId} (${size} bytes)`);

			await this.media.finishConvert(
				lessonId,
				jobId,
				this.storage.publicUrl(key),
			);
			await this.progress(job, { state: "done", percent: 100 });
		} finally {
			/* @info - The temp deck is the only copy that ever leaves Drive here; the
			 * original stays in the bucket under its own key. */
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	};

	private soffice = (dir: string, input: string) =>
		new Promise<void>((resolve, reject) => {
			const child = spawn(
				SOFFICE,
				[
					"--headless",
					"--norestore",
					"--convert-to",
					"pdf",
					"--outdir",
					dir,
					input,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);

			let stderr = "";
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString().slice(0, 2_000);
			});
			child.on("error", () =>
				reject(new Error(MediaJobMessages.CONVERTER_MISSING)),
			);
			child.on("close", (code) => {
				if (code === 0) return resolve();
				reject(
					new Error(`${MediaJobMessages.CONVERT_FAILED} ${stderr}`.trim()),
				);
			});
		});
}
