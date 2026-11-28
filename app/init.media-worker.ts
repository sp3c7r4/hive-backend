/**
 * Media worker entry point: the media queue alone, in its own process.
 *
 * Why separate: `pptx_convert` shells out to LibreOffice, which the API host and
 * the main worker do not install. This entry is what the converter container
 * runs, so the conversion dependency stays inside that image and the certificate
 * worker's Chromium never has to share it.
 *
 * Run via:
 *   npm run start:dev:media        (development, needs LibreOffice on PATH)
 *   npm run start:prod:media       (production, inside the image)
 *
 * Exactly one process may consume the media queue. Set MEDIA_WORKER=container so
 * `init.workers.ts` stops registering it here.
 */

import { connectPostgresDB } from "@/db/postgres.db";
import { CacheService } from "@/services/cache.service";
import { MediaWorkerService } from "@/services/workers/media.worker.service";

CacheService.getInstance();
connectPostgresDB(() => {
	console.log("[MediaWorker] Database connected");

	MediaWorkerService.getInstance();

	console.log("[MediaWorker] All workers registered and listening.");

	/* @info - A stalled Redis or Postgres kills the container instead of leaving a
	 * zombie that holds the queue lock. Compose restarts it. */
	process.on("unhandledRejection", (reason) => {
		console.error("[MediaWorker] Unhandled rejection", reason);
		process.exit(1);
	});
});
