/**
 * Media worker entry point: the media queue alone, in its own process.
 *
 * Why separate: a Drive copy is a long upload that should not share a process
 * with the API's requests or the certificate worker's Chromium, and the deploy
 * already starts this entry as its own container.
 *
 * Run via:
 *   npm run start:dev:media        (development)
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
