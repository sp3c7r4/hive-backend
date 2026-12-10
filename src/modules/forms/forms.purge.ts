import { and, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { blogPosts } from "@/modules/blog/blog.model";
import { communities } from "@/modules/communities/community.model";
import { courses } from "@/modules/courses/course.model";
import { StorageService } from "@/services/storage.service";
import { FormFilesService } from "./forms.files.service";
import { formResponses, forms } from "./forms.model";

const DAY = 24 * 60 * 60 * 1000;
export const RETENTION_DAYS = 30;

/**
 * @info - Deletion has to delete. A form soft-deleted more than 30 days ago is removed with
 * its responses (the FK cascades), and an IP hash is only useful for the rate limit window, so
 * it is cleared from responses older than 30 days. A purged form's cover image is deleted from
 * storage too, but only from the owner's own cover folder and only when nothing else uses it.
 */
export const purgeForms = async (now = new Date()) => {
	const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY);
	const db = getDb();
	const files = FormFilesService.getInstance();
	/* @info - D17: a form's S3 objects go first. A form whose objects could not all be deleted
	 * keeps its rows (the FK would drop the keys) and is tried again tomorrow. */
	const due = await db
		.select({ id: forms.id })
		.from(forms)
		.where(and(isNotNull(forms.deletedAt), lt(forms.deletedAt, cutoff)));
	const ready: number[] = [];
	for (const { id } of due) if (await files.purgeFormFiles(id)) ready.push(id);
	const removed = await db
		.delete(forms)
		.where(inArray(forms.id, ready.length ? ready : [-1]))
		.returning({
			id: forms.id,
			ownerId: forms.ownerId,
			cover: forms.coverImageUrl,
		});

	/* @info - A cover URL is whatever the instructor saved, so it may point at someone else's
	 * object, or at their own course or community cover. Delete only an object in the form owner's
	 * own cover folder that no form, blog post, course or community still uses. */
	let coversDeleted = 0;
	for (const { ownerId, cover } of removed) {
		if (!cover?.startsWith(config.cdn.url)) continue;
		const key = cover.slice(config.cdn.url.length);
		if (!key.startsWith(`images/covers/${ownerId}/`) || key.includes(".."))
			continue;
		const users = await Promise.all(
			[forms, blogPosts, courses, communities].map((table) =>
				db
					.select({ id: table.id })
					.from(table)
					.where(eq(table.coverImageUrl, cover))
					.limit(1),
			),
		);
		if (users.some((rows) => rows.length > 0)) continue;
		try {
			await StorageService.getInstance().delete(key);
			coversDeleted += 1;
		} catch {
			/* a missing object is already gone; the next purge does not retry, which is fine */
		}
	}

	const cleared = await db
		.update(formResponses)
		.set({ ipHash: null })
		.where(
			and(
				isNotNull(formResponses.ipHash),
				lt(formResponses.submittedAt, cutoff),
			),
		)
		.returning({ id: formResponses.id });
	const swept = await files.sweep(now);
	return {
		filesSwept: swept.files,
		filesFailed: swept.failed,
		formsDeleted: removed.length,
		coversDeleted,
		ipHashesCleared: cleared.length,
	};
};
