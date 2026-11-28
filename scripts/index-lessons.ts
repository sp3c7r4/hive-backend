/**
 * @info - One-time backfill: enqueue every published lesson for indexing.
 *
 * Indexing runs on lesson create, lesson edit and quiz-question edits, so a
 * lesson that has not been touched since the tutor shipped has no chunks, and
 * the tutor cannot answer about it. Run once with:
 *
 *   npx dotenvx run -f .env.development -- npx tsx scripts/index-lessons.ts
 *
 * Re-runnable: the worker replaces a lesson's chunks, so a second run costs
 * embedding time and nothing else.
 */
import { eq } from "drizzle-orm";
import { connectPostgresDB, getDb } from "@/db/postgres.db";
import { lessons } from "@/modules/courses/course.model";
import { enqueueLessonForIndexing } from "@/services/queues/lesson-chunk.queue.service";

const run = async () => {
	await connectPostgresDB(() => {});
	const rows = await getDb()
		.select({ id: lessons.id, title: lessons.title })
		.from(lessons)
		.where(eq(lessons.status, "published"));

	console.log(`Indexing ${rows.length} published lessons…`);
	let queued = 0;
	for (const lesson of rows) {
		await enqueueLessonForIndexing(lesson.id);
		queued++;
		if (queued % 25 === 0) console.log(`  ${queued}/${rows.length}`);
	}
	console.log(
		`Queued ${queued} lessons. The lesson-chunk worker does the rest; watch its log for "[LessonChunk] Lesson … indexed".`,
	);
	process.exit(0);
};

run().catch((error) => {
	console.error("Backfill failed:", error);
	process.exit(1);
});
