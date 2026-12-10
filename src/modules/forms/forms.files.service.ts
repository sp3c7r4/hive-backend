import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import {
	throwConflictError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import { StorageService } from "@/services/storage.service";
import { serviceLogger } from "@/utils";
import {
	contentDispositionFor,
	fileKey,
	finalKeyOf,
	kindsAllow,
	newPublicId,
	sanitizeName,
	sniffMime,
	stagingKeyOf,
} from "./forms.files";
import { FormFieldErrors, FormMessages } from "./forms.message";
import { type Form, type FormFile, formFiles } from "./forms.model";
import { type Answers, type FormDefinition, LIMITS } from "./forms.types";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

const HOUR = 3_600_000;

/**
 * @info - File upload questions (spec 2026-12-10). This service owns the `form_files` table and
 * the S3 objects. It knows nothing about slugs or rate limits: FormsService resolves the public
 * form and the IP limit first and hands the form here, so the two never import each other.
 * Logs carry ids, sizes and outcomes only (D21): never a name, a key or an IP.
 */
export class FormFilesService {
	private static instance: FormFilesService;
	private readonly log = serviceLogger("FormFiles");
	private readonly storage = StorageService.getInstance();
	static getInstance(): FormFilesService {
		if (!this.instance) this.instance = new FormFilesService();
		return this.instance;
	}
	private constructor() {}

	private line = (
		route: string,
		formId: number,
		fileId: string,
		result: string,
	) =>
		this.log.info(
			`form file ${route}: form=${formId} file=${fileId} outcome=${result}`,
		);

	/* ------------------------------ respondent side ------------------------------ */

	async presign(
		form: Form,
		body: { fieldId: string; name: string; size: number; type: string },
	) {
		const field = form.definition.sections
			.flatMap((s) => s.fields)
			.find((f) => f.id === body.fieldId);
		if (field?.type !== "file_upload" || !field.files)
			throw new FormFieldErrors({
				fieldId: FormMessages.FILE_QUESTION_UNKNOWN,
			});
		if (!kindsAllow(field.files.kinds, body.type))
			throw new FormFieldErrors({ type: FormMessages.FILE_TYPE_NOT_ALLOWED });

		const db = getDb();
		/* @info - Review F4: only a pending row young enough to be confirmed counts. An older one is
		 * dead (confirm refuses it), so abandoned rows cannot lock a form for the sweep's interval. */
		const confirmable = new Date(
			Date.now() - LIMITS.confirmWindowMinutes * 60_000,
		);
		const [{ n } = { n: 0 }] = await db
			.select({ n: sql<number>`count(*)::int` })
			.from(formFiles)
			.where(
				and(
					eq(formFiles.formId, form.id),
					eq(formFiles.status, "pending"),
					gt(formFiles.createdAt, confirmable),
				),
			);
		if (n >= LIMITS.pendingFilesPerForm) {
			this.line("presign", form.id, "-", "pending-cap");
			return null;
		}

		const publicId = newPublicId();
		const key = fileKey(config.deployEnv, form.id, publicId, body.type);
		await db.insert(formFiles).values({
			publicId,
			formId: form.id,
			ownerId: form.ownerId,
			fieldId: field.id,
			key,
			name: sanitizeName(body.name, body.type),
			sizeBytes: body.size,
			mime: body.type,
		});
		const { url } = await this.storage.generatePresignedUploadUrl({
			key,
			contentType: body.type,
			contentLength: body.size,
			signContentType: true,
			expiresIn: LIMITS.presignSeconds,
		});
		this.line("presign", form.id, publicId, "ok");
		return {
			id: publicId,
			url,
			headers: { "Content-Type": body.type },
			expiresIn: LIMITS.presignSeconds,
		};
	}

	private findOf = async (formId: number, publicId: string) => {
		const [row] = await getDb()
			.select()
			.from(formFiles)
			.where(
				and(eq(formFiles.publicId, publicId), eq(formFiles.formId, formId)),
			)
			.limit(1);
		return row;
	};

	/**
	 * @info - Deletes the objects (the final one and the staging one), then the row. Review F2: a
	 * presigned PUT URL outlives the row, so for a row younger than the URL's life (plus a minute)
	 * the row stays as `deleting` and the sweep removes it after the URL has expired; a later PUT
	 * to the staging key then still finds a row to clean up. If S3 fails the row also stays
	 * `deleting`. Nothing here throws at a respondent. Returns how many rows are gone.
	 */
	async dispose(rows: Pick<FormFile, "id" | "key" | "createdAt">[]) {
		let gone = 0;
		const live = (LIMITS.presignSeconds + LIMITS.stagingGraceSeconds) * 1000;
		for (const r of rows) {
			try {
				/* @info - Whichever key the row holds, remove all three it can have touched: the staging
				 * object, the final copy (a confirm can fail after the copy, while the row still names
				 * the staging key), and the key itself. */
				for (const key of new Set([
					r.key,
					stagingKeyOf(r.key),
					finalKeyOf(r.key),
				]))
					await this.storage.delete(key);
				if (Date.now() - r.createdAt.getTime() < live) {
					await getDb()
						.update(formFiles)
						.set({ status: "deleting" })
						.where(eq(formFiles.id, r.id));
					continue;
				}
				await getDb().delete(formFiles).where(eq(formFiles.id, r.id));
				gone += 1;
			} catch {
				await getDb()
					.update(formFiles)
					.set({ status: "deleting" })
					.where(eq(formFiles.id, r.id));
			}
		}
		return gone;
	}

	async confirm(form: Form, publicId: string, assertOpen: () => void) {
		const row = await this.findOf(form.id, publicId);
		if (!row || row.status === "deleting")
			throwNotFoundError(FormMessages.FILE_NOT_FOUND);
		const file = row as FormFile;
		const view = {
			id: file.publicId,
			name: file.name,
			size: file.sizeBytes,
			type: file.mime,
		};
		/* @info - Idempotent: a file that is already ready answers 200 even if the form has since closed. */
		if (file.status === "ready") return view;
		assertOpen();

		const finalKey = finalKeyOf(file.key);
		type Outcome =
			| "ok"
			| "ready"
			| "gone"
			| "expired"
			| "incomplete"
			| "mismatch"
			| "full";
		/**
		 * @info - Round 3. Everything that decides this file's fate runs in one transaction that holds the
		 * FILE row lock, so two confirms of the same file are strictly one after the other: the second
		 * waits, then sees `ready` and copies nothing. Without it a second confirm could copy the
		 * staging key (re-PUT by the attacker) over the final object a first confirm had already
		 * verified and committed. The lock is on the file row, then a short advisory lock for the quota,
		 * never the form row: submit holds the form row and then updates file rows, so taking the form
		 * row here would be a lock-order cycle.
		 */
		const outcome = await getDb().transaction(async (tx): Promise<Outcome> => {
			const [locked] = await tx
				.select()
				.from(formFiles)
				.where(eq(formFiles.id, file.id))
				.for("update");
			if (!locked || locked.status === "deleting") return "gone";
			if (locked.status === "ready") return "ready";
			if (
				Date.now() - locked.createdAt.getTime() >
				LIMITS.confirmWindowMinutes * 60_000
			)
				return "expired";

			const head = await this.storage.head(locked.key);
			if (!head || head.size !== locked.sizeBytes) return "incomplete";

			/* @info - Review F1. Copy the uploaded bytes to a final key no presigned URL covers, then
			 * verify the COPY (size and magic bytes). Whatever is PUT to the staging key afterwards can
			 * never reach a link, because only the final key is ever signed for the owner. */
			let copied: { size: number } | null = null;
			let first: Uint8Array = new Uint8Array();
			try {
				await this.storage.copy(locked.key, finalKey);
				copied = await this.storage.head(finalKey);
				if (copied) first = await this.storage.getRange(finalKey, 16);
			} catch (error) {
				/* we hold the lock on a pending row, so no other confirm owns this final key */
				await this.storage.delete(finalKey).catch(() => {});
				const e = error as {
					name?: string;
					$metadata?: { httpStatusCode?: number };
				};
				/* the staging object vanished (discard or sweep raced us): not a server fault */
				if (e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404)
					return "incomplete";
				throw error;
			}
			if (
				!copied ||
				copied.size !== locked.sizeBytes ||
				sniffMime(first) !== locked.mime
			)
				return "mismatch";

			/* @info - Quota. A short advisory lock per form serialises the sums, so two confirms on one
			 * form cannot both pass the last megabyte. The owner total spans forms and is not serialised:
			 * it can overshoot by a few files at most (spec risk). Only `ready` files count, and never
			 * this file itself. */
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`form-files-quota:${form.id}`}))`,
			);
			const sum = (where: ReturnType<typeof and>) =>
				tx
					.select({
						n: sql<number>`coalesce(sum(${formFiles.sizeBytes}), 0)::float8`,
					})
					.from(formFiles)
					.where(where);
			const [f] = await sum(
				and(
					eq(formFiles.formId, form.id),
					eq(formFiles.status, "ready"),
					ne(formFiles.id, file.id),
				),
			);
			const [o] = await sum(
				and(
					eq(formFiles.ownerId, locked.ownerId),
					eq(formFiles.status, "ready"),
					ne(formFiles.id, file.id),
				),
			);
			if (
				(f?.n ?? 0) + locked.sizeBytes > LIMITS.formFileBytes ||
				(o?.n ?? 0) + locked.sizeBytes > LIMITS.ownerFileBytes
			)
				return "full";
			await tx
				.update(formFiles)
				.set({ status: "ready", key: finalKey, confirmedAt: new Date() })
				.where(eq(formFiles.id, file.id));
			return "ok";
		});

		/* @info - Side effects happen after the lock is released: `fail` updates the same row. Only the
		 * request that moves a `pending` row to `deleting` disposes it. */
		const fail = async (result: string, then: () => never) => {
			const [claimed] = await getDb()
				.update(formFiles)
				.set({ status: "deleting" })
				.where(and(eq(formFiles.id, file.id), eq(formFiles.status, "pending")))
				.returning({ id: formFiles.id });
			if (claimed) await this.dispose([file]);
			this.line("confirm", form.id, file.publicId, result);
			return then();
		};
		switch (outcome) {
			case "ready":
				return view;
			case "gone":
				this.line("confirm", form.id, file.publicId, "gone");
				return throwNotFoundError(FormMessages.FILE_NOT_FOUND);
			case "expired":
			case "incomplete":
				return fail(outcome, () =>
					throwConflictError(FormMessages.UPLOAD_INCOMPLETE),
				);
			case "mismatch":
				return fail("mismatch", () => {
					throw new HTTPException(422, {
						message: FormMessages.FILE_NOT_ALLOWED,
					});
				});
			case "full":
				return fail("storage-full", () =>
					throwConflictError(FormMessages.STORAGE_FULL),
				);
			default:
				void this.storage.delete(file.key).catch(() => {});
				this.line("confirm", form.id, file.publicId, "ready");
				return view;
		}
	}

	/** @info - Only a file nothing is attached to. An attached file leaves with its response. */
	async discard(form: Form, publicId: string) {
		const row = await this.findOf(form.id, publicId);
		if (!row || row.responseId !== null || row.status === "deleting")
			throwNotFoundError(FormMessages.FILE_NOT_FOUND);
		/* @info - Review F7: the guard is in the UPDATE, so a submit that attached the file a moment
		 * ago cannot have its file deleted from under it. */
		const [claimed] = await getDb()
			.update(formFiles)
			.set({ status: "deleting" })
			.where(
				and(
					eq(formFiles.id, row!.id),
					isNull(formFiles.responseId),
					inArray(formFiles.status, ["pending", "ready"]),
				),
			)
			.returning({ id: formFiles.id });
		if (!claimed) throwNotFoundError(FormMessages.FILE_NOT_FOUND);
		await this.dispose([row!]);
		this.line("discard", form.id, publicId, "ok");
	}

	/* --------------------------------- attaching --------------------------------- */

	/**
	 * @info - D9, D14. Called inside the response transaction with the form row locked. Replaces
	 * each file answer with what the database knows about those files (never what the client said)
	 * and returns the rows to attach once the response id exists. `ownResponseId` lets an edit keep
	 * files already attached to that same response. Throws FormFieldErrors on the first bad question.
	 */
	async resolve(
		tx: Tx,
		def: FormDefinition,
		formId: number,
		answers: Answers,
		ownResponseId: number | null,
	) {
		const attach: number[] = [];
		let total = 0;
		const errors: Record<string, string> = {};
		const out: Answers = { ...answers };

		for (const field of def.sections.flatMap((s) => s.fields)) {
			if (field.type !== "file_upload") continue;
			const v = answers[field.id];
			if (!v || typeof v !== "object" || !("files" in v)) continue;
			const ids = v.files.map((f) => f.id);
			const rows = await tx
				.select()
				.from(formFiles)
				.where(
					and(
						eq(formFiles.formId, formId),
						eq(formFiles.fieldId, field.id),
						inArray(formFiles.publicId, ids),
					),
				);
			const byId = new Map(rows.map((r) => [r.publicId, r]));
			const bad = ids.some((id) => {
				const r = byId.get(id);
				return (
					r?.status !== "ready" ||
					/* a ready file nothing is attached to is swept after unattachedHours; do not attach one
					 * that is already due, or the sweep could delete it from under the new response */
					(r.responseId === null &&
						Date.now() - r.createdAt.getTime() >
							LIMITS.unattachedHours * HOUR) ||
					(r.responseId !== null && r.responseId !== ownResponseId) ||
					!field.files ||
					!kindsAllow(field.files.kinds, r.mime)
				);
			});
			if (bad) {
				errors[field.id] = FormMessages.FILE_INVALID;
				continue;
			}
			const picked = ids.map((id) => byId.get(id) as FormFile);
			total += picked.reduce((a, r) => a + r.sizeBytes, 0);
			if (total > LIMITS.responseFileBytes) {
				errors[field.id] = FormMessages.FILES_TOO_LARGE;
				continue;
			}
			for (const r of picked) {
				if (r.responseId === null) attach.push(r.id);
			}
			out[field.id] = {
				files: picked.map((r) => ({
					id: r.publicId,
					name: r.name,
					size: r.sizeBytes,
					type: r.mime,
				})),
			};
		}
		if (Object.keys(errors).length > 0) throw new FormFieldErrors(errors);
		return { answers: out, attach };
	}

	/** @info - The guard is in the UPDATE (still `ready`, still unattached), and a short count fails the
	 * whole response: a file discarded or swept between the read and this write cannot be attached. */
	async attach(tx: Tx, responseId: number, rowIds: number[]) {
		if (rowIds.length === 0) return;
		const attached = await tx
			.update(formFiles)
			.set({ responseId })
			.where(
				and(
					inArray(formFiles.id, rowIds),
					isNull(formFiles.responseId),
					eq(formFiles.status, "ready"),
				),
			)
			.returning({ id: formFiles.id });
		if (attached.length !== rowIds.length)
			throwConflictError(FormMessages.FILE_INVALID);
	}

	/** @info - Files of this response that the new answers no longer list become `deleting`. */
	async dropMissing(
		tx: Tx,
		responseId: number,
		def: FormDefinition,
		kept: Answers,
	) {
		/* @info - Only the active file questions: a removed question's files stay with its answer. */
		const activeFileFields = def.sections
			.flatMap((s) => s.fields)
			.filter((f) => f.type === "file_upload")
			.map((f) => f.id);
		if (activeFileFields.length === 0) return;
		const keepIds = Object.values(kept).flatMap((v) =>
			v && typeof v === "object" && "files" in v
				? v.files.map((f) => f.id)
				: [],
		);
		await tx
			.update(formFiles)
			.set({ status: "deleting" })
			.where(
				and(
					eq(formFiles.responseId, responseId),
					inArray(formFiles.fieldId, activeFileFields),
					keepIds.length
						? sql`${formFiles.publicId} NOT IN (${sql.join(
								keepIds.map((i) => sql`${i}`),
								sql`, `,
							)})`
						: sql`true`,
				),
			);
	}

	/** @info - Marks every file attached to these responses; the caller disposes after commit. */
	async markResponses(tx: Tx, formId: number, responseId?: number) {
		await tx
			.update(formFiles)
			.set({ status: "deleting" })
			.where(
				and(
					eq(formFiles.formId, formId),
					responseId === undefined
						? sql`${formFiles.responseId} IS NOT NULL`
						: eq(formFiles.responseId, responseId),
				),
			);
	}

	/** @info - Best effort after a commit; whatever fails stays `deleting` for the sweep. */
	flushDeleting = async (formId: number) => {
		const rows = await getDb()
			.select({
				id: formFiles.id,
				key: formFiles.key,
				createdAt: formFiles.createdAt,
			})
			.from(formFiles)
			.where(
				and(eq(formFiles.formId, formId), eq(formFiles.status, "deleting")),
			)
			.limit(200);
		await this.dispose(rows);
	};

	/* ---------------------------------- owner side ---------------------------------- */

	/** @info - D10. 404 for "not yours" and "not there" alike. */
	async ownerLink(ownerId: number, publicId: string) {
		const [row] = await getDb()
			.select()
			.from(formFiles)
			.where(
				and(
					eq(formFiles.publicId, publicId),
					eq(formFiles.ownerId, ownerId),
					eq(formFiles.status, "ready"),
				),
			)
			.limit(1);
		if (!row) throwNotFoundError(FormMessages.FILE_NOT_FOUND);
		const url = await this.storage.generatePresignedDownloadUrl({
			key: row!.key,
			expiresIn: LIMITS.linkSeconds,
			responseContentDisposition: contentDispositionFor(row!.name),
			responseContentType: row!.mime,
		});
		this.line("link", row!.formId, row!.publicId, "ok");
		return { url, expiresIn: LIMITS.linkSeconds };
	}

	/* ------------------------------------ sweeper ------------------------------------ */

	/**
	 * @info - D16, D17. Part of the forms purge job. Removes: rows waiting in `deleting` (once the
	 * presigned URL they came from has expired), pending rows past the confirm window (they can no
	 * longer be confirmed), and ready files nothing is attached to after 24 hours. Then it deletes the
	 * staging object again for files confirmed in the last two days, because a presigned PUT could
	 * have written to it after confirm (review F1, F2); S3 delete of a missing key succeeds, so
	 * repeats are safe. Review F5: loops in batches of 500 (at most 10 a run) so a backlog drains.
	 */
	async sweep(now = new Date()) {
		const db = getDb();
		const live = (LIMITS.presignSeconds + LIMITS.stagingGraceSeconds) * 1000;
		const expired = new Date(now.getTime() - live);
		const pendingCutoff = new Date(
			now.getTime() - Math.max(LIMITS.confirmWindowMinutes * 60_000, live),
		);
		const unattachedCutoff = new Date(
			now.getTime() - LIMITS.unattachedHours * HOUR,
		);
		/* @info - Round 3: the same predicate selects and claims, so a pending file that was confirmed
		 * (or a ready one that gained a response) between the two steps is no longer due and is skipped. */
		const due = or(
			and(eq(formFiles.status, "deleting"), lt(formFiles.createdAt, expired)),
			and(
				eq(formFiles.status, "pending"),
				lt(formFiles.createdAt, pendingCutoff),
			),
			and(
				eq(formFiles.status, "ready"),
				isNull(formFiles.responseId),
				lt(formFiles.createdAt, unattachedCutoff),
			),
		);
		let files = 0;
		let failed = 0;
		for (let batch = 0; batch < 10; batch++) {
			const rows = await db
				.select({
					id: formFiles.id,
					key: formFiles.key,
					createdAt: formFiles.createdAt,
				})
				.from(formFiles)
				.where(due)
				.limit(500);
			if (rows.length === 0) break;
			/* @info - Claim first: a ready file that gained a response since the select is not ours to
			 * delete. `deleting` and `pending` rows pass the guard as they are. */
			const claimed = await db
				.update(formFiles)
				.set({ status: "deleting" })
				.where(
					and(
						inArray(
							formFiles.id,
							rows.map((r) => r.id),
						),
						due,
					),
				)
				.returning({
					id: formFiles.id,
					key: formFiles.key,
					createdAt: formFiles.createdAt,
				});
			const removed = await this.dispose(claimed);
			files += removed;
			failed += claimed.length - removed;
			if (removed === 0 || rows.length < 500) break;
		}

		const recent = await db
			.select({ key: formFiles.key })
			.from(formFiles)
			.where(
				and(
					eq(formFiles.status, "ready"),
					lt(formFiles.confirmedAt, expired),
					gt(formFiles.confirmedAt, new Date(now.getTime() - 48 * HOUR)),
				),
			)
			.limit(2000);
		for (const r of recent) {
			const staging = stagingKeyOf(r.key);
			if (staging !== r.key) await this.storage.delete(staging).catch(() => {});
		}
		return { files, failed };
	}

	/** @info - D17: purge deletes a form's objects first; true only if every one is gone. */
	async purgeFormFiles(formId: number) {
		const rows = await getDb()
			.select({
				id: formFiles.id,
				key: formFiles.key,
				createdAt: formFiles.createdAt,
			})
			.from(formFiles)
			.where(eq(formFiles.formId, formId));
		return (await this.dispose(rows)) === rows.length;
	}
}
