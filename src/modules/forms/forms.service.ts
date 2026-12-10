import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { EmailJobNames, EmailTemplates } from "@/enums";
import {
	throwBadRequestError,
	throwConflictError,
	throwGoneError,
	throwInternalServerError,
	throwNotFoundError,
	throwRateLimitError,
} from "@/helpers/errors/throw-errors";
import { users } from "@/modules/user/user.model";
import { CacheService } from "@/services/cache.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import { serviceLogger } from "@/utils";
import { validateAnswers } from "./forms.answers";
import {
	countFields,
	publicDefinition,
	reconcileDefinition,
	shapeChanges,
} from "./forms.definition";
import { FormFilesService } from "./forms.files.service";
import { FormFieldErrors, FormMessages } from "./forms.message";
import { type Form, formResponses, forms } from "./forms.model";
import { type Answers, type FormDefinition, LIMITS } from "./forms.types";

const SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const newSlug = () => {
	const bytes = randomBytes(10);
	return Array.from(bytes, (b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join(
		"",
	);
};
const newId = () => {
	const bytes = randomBytes(12);
	return Array.from(
		bytes,
		(b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36],
	).join("");
};

const emptyDefinition = (): FormDefinition => ({
	sections: [{ id: newId(), title: "Section 1", fields: [] }],
	archivedFields: [],
});

const isUniqueViolation = (error: unknown) =>
	typeof error === "object" &&
	error !== null &&
	((error as { code?: string }).code === "23505" ||
		(error as { cause?: { code?: string } }).cause?.code === "23505");

export const stateOf = (f: Pick<Form, "closesAt" | "responseCount">) =>
	f.closesAt && f.closesAt.getTime() <= Date.now()
		? "closed"
		: f.responseCount >= LIMITS.responsesPerForm
			? "full"
			: "open";

const toCard = (f: Form) => ({
	id: f.id,
	title: f.title,
	description: f.description,
	slug: f.slug,
	status: f.status,
	coverImageUrl: f.coverImageUrl,
	sectionCount: f.definition.sections.length,
	fieldCount: countFields(f.definition),
	responseCount: f.responseCount,
	lastResponseAt: f.lastResponseAt,
	closesAt: f.closesAt,
	state: f.status === "published" ? stateOf(f) : "draft",
	updatedAt: f.updatedAt,
});

const toDetail = (f: Form) => ({
	...toCard(f),
	confirmationMessage: f.confirmationMessage,
	notifyOwner: f.notifyOwner,
	interactive: f.interactive,
	version: f.version,
	definition: f.definition,
	createdAt: f.createdAt,
});

export class FormsService {
	private static instance: FormsService;
	/** @info - Public routes log one line each: form id, how many fields were answered, the
	 * outcome. Never an answer, a token, an IP or an email address (AC40). */
	private readonly log = serviceLogger("Forms");
	private outcome = (
		route: "submit" | "edit-read" | "edit-save",
		formId: number,
		fields: number,
		result: string,
	) =>
		this.log.info(
			`form ${route}: form=${formId} fields=${fields} outcome=${result}`,
		);
	static getInstance(): FormsService {
		if (!this.instance) this.instance = new FormsService();
		return this.instance;
	}
	private constructor() {}
	private files = FormFilesService.getInstance();

	/* ------------------------------ owner side ------------------------------ */

	private ownedWhere = (ownerId: number, id: number) =>
		and(eq(forms.id, id), eq(forms.ownerId, ownerId), isNull(forms.deletedAt));

	private mustOwn = async (ownerId: number, id: number): Promise<Form> => {
		const [row] = await getDb()
			.select()
			.from(forms)
			.where(this.ownedWhere(ownerId, id))
			.limit(1);
		if (!row) throwNotFoundError(FormMessages.NOT_FOUND);
		return row!;
	};

	/** @info - Which of these field ids have at least one stored answer. Read only when an edit
	 * would change a field's answer shape (D6), so an ordinary autosave costs nothing. */
	private answeredAmong = async (
		db: Pick<ReturnType<typeof getDb>, "execute">,
		formId: number,
		fieldIds: string[],
	): Promise<Set<string>> => {
		if (fieldIds.length === 0) return new Set();
		const result = await db.execute(
			sql`SELECT DISTINCT k FROM ${formResponses}, jsonb_object_keys(${formResponses.answers}) AS k WHERE ${formResponses.formId} = ${formId} AND k IN (${sql.join(
				fieldIds.map((f) => sql`${f}`),
				sql`, `,
			)})`,
		);
		return new Set((result.rows as { k: string }[]).map((r) => r.k));
	};

	private assertUnderCap = async (ownerId: number) => {
		const [{ total } = { total: 0 }] = await getDb()
			.select({ total: count() })
			.from(forms)
			.where(and(eq(forms.ownerId, ownerId), isNull(forms.deletedAt)));
		if (total >= LIMITS.formsPerOwner)
			throwConflictError(FormMessages.CAP_REACHED);
	};

	private insertWithSlug = async (
		values: Omit<typeof forms.$inferInsert, "slug">,
	) => {
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				const [row] = await getDb()
					.insert(forms)
					.values({ ...values, slug: newSlug() })
					.returning();
				return row!;
			} catch (error) {
				if (!isUniqueViolation(error)) throw error;
			}
		}
		throw new Error("Could not allocate a form slug");
	};

	async create(ownerId: number, title: string) {
		await this.assertUnderCap(ownerId);
		const row = await this.insertWithSlug({
			ownerId,
			title,
			definition: emptyDefinition(),
		});
		return toDetail(row);
	}

	async duplicate(ownerId: number, id: number) {
		const source = await this.mustOwn(ownerId, id);
		await this.assertUnderCap(ownerId);
		/* @info - Active fields and options only, restamped as version 1: a copy starts fresh. */
		const definition = reconcileDefinition(
			null,
			publicDefinition(source.definition),
			1,
			new Set(),
		);
		const row = await this.insertWithSlug({
			ownerId,
			title: `Copy of ${source.title}`.slice(0, 200),
			description: source.description,
			coverImageUrl: source.coverImageUrl,
			confirmationMessage: source.confirmationMessage,
			interactive: source.interactive,
			definition,
		});
		return toDetail(row);
	}

	async list(ownerId: number) {
		const rows = await getDb()
			.select()
			.from(forms)
			.where(and(eq(forms.ownerId, ownerId), isNull(forms.deletedAt)))
			.orderBy(desc(forms.updatedAt));
		return rows.map(toCard);
	}

	async get(ownerId: number, id: number) {
		return toDetail(await this.mustOwn(ownerId, id));
	}

	async update(
		ownerId: number,
		id: number,
		data: {
			version: number;
			title?: string;
			description?: string | null;
			coverImageUrl?: string | null;
			closesAt?: string | null;
			confirmationMessage?: string | null;
			notifyOwner?: boolean;
			interactive?: boolean;
			definition?: FormDefinition;
		},
	) {
		await this.mustOwn(ownerId, id);
		/* @info - D6 safety net without a race: the form row is locked while we read which fields
		 * have answers and write the new definition. Submit and edit-save lock the same row before
		 * they validate, so no answer in the old shape can land between the read and the write. */
		const row = await this.safeWrite(() =>
			getDb().transaction(async (tx) => {
				const [existing] = await tx
					.select()
					.from(forms)
					.where(this.ownedWhere(ownerId, id))
					.for("update");
				if (!existing) throwNotFoundError(FormMessages.NOT_FOUND);
				if (existing!.version !== data.version)
					throwConflictError(FormMessages.STALE_VERSION);

				const nextVersion = existing!.version + 1;
				const set: Partial<typeof forms.$inferInsert> = {
					version: nextVersion,
				};
				if (data.title !== undefined) set.title = data.title;
				if (data.description !== undefined) set.description = data.description;
				if (data.coverImageUrl !== undefined)
					set.coverImageUrl = data.coverImageUrl;
				if (data.closesAt !== undefined)
					set.closesAt = data.closesAt ? new Date(data.closesAt) : null;
				if (data.confirmationMessage !== undefined)
					set.confirmationMessage = data.confirmationMessage;
				if (data.notifyOwner !== undefined) set.notifyOwner = data.notifyOwner;
				if (data.interactive !== undefined) set.interactive = data.interactive;
				if (data.definition)
					set.definition = reconcileDefinition(
						existing!.definition,
						data.definition,
						nextVersion,
						existing!.responseCount > 0
							? await this.answeredAmong(
									tx,
									id,
									shapeChanges(existing!.definition, data.definition),
								)
							: new Set(),
					);

				const [updated] = await tx
					.update(forms)
					.set(set)
					.where(
						and(this.ownedWhere(ownerId, id), eq(forms.version, data.version)),
					)
					.returning();
				if (!updated) throwConflictError(FormMessages.STALE_VERSION);
				return updated!;
			}),
		);
		return toDetail(row);
	}

	/**
	 * @info - A database error can carry the query's parameters (respondents' answers) in its
	 * message, and the error handler prints what it gets. Our own HTTP errors pass through; anything
	 * else becomes a plain 500 with nothing attached (D21).
	 */
	private safeWrite = async <T>(work: () => Promise<T>): Promise<T> => {
		try {
			return await work();
		} catch (error) {
			if (error instanceof HTTPException || error instanceof FormFieldErrors)
				throw error;
			this.log.error(
				`forms write failed: ${(error as { name?: string })?.name ?? "Error"}`,
			);
			return throwInternalServerError(FormMessages.SAVE_FAILED);
		}
	};

	async setStatus(ownerId: number, id: number, status: "draft" | "published") {
		const existing = await this.mustOwn(ownerId, id);
		if (status === "published") {
			if (countFields(existing.definition) === 0)
				throwBadRequestError(FormMessages.NOTHING_TO_PUBLISH);
			if (existing.closesAt && existing.closesAt.getTime() <= Date.now())
				throwBadRequestError("The close date is in the past. Change it first.");
		}
		const [row] = await getDb()
			.update(forms)
			.set({ status })
			.where(this.ownedWhere(ownerId, id))
			.returning();
		return toDetail(row!);
	}

	async remove(ownerId: number, id: number) {
		await this.mustOwn(ownerId, id);
		await getDb()
			.update(forms)
			.set({ deletedAt: new Date() })
			.where(this.ownedWhere(ownerId, id));
	}

	/* ------------------------------- responses ------------------------------- */

	async listResponses(
		ownerId: number,
		id: number,
		page: number,
		limit: number,
	) {
		await this.mustOwn(ownerId, id);
		const db = getDb();
		const [items, [{ total } = { total: 0 }]] = await Promise.all([
			db
				.select({
					id: formResponses.id,
					submittedAt: formResponses.submittedAt,
					formVersion: formResponses.formVersion,
					answers: formResponses.answers,
				})
				.from(formResponses)
				.where(eq(formResponses.formId, id))
				.orderBy(desc(formResponses.submittedAt), desc(formResponses.id))
				.limit(limit)
				.offset((page - 1) * limit),
			db
				.select({ total: count() })
				.from(formResponses)
				.where(eq(formResponses.formId, id)),
		]);
		return { items, page, limit, total };
	}

	async allResponses(ownerId: number, id: number) {
		const form = await this.mustOwn(ownerId, id);
		const rows = await getDb()
			.select({
				id: formResponses.id,
				submittedAt: formResponses.submittedAt,
				answers: formResponses.answers,
			})
			.from(formResponses)
			.where(eq(formResponses.formId, id))
			.orderBy(formResponses.submittedAt, formResponses.id)
			.limit(LIMITS.responsesPerForm);
		return { form, rows };
	}

	async deleteResponse(ownerId: number, id: number, responseId: number) {
		await this.mustOwn(ownerId, id);
		await getDb().transaction(async (tx) => {
			await this.files.markResponses(tx, id, responseId);
			const gone = await tx
				.delete(formResponses)
				.where(
					and(eq(formResponses.id, responseId), eq(formResponses.formId, id)),
				)
				.returning({ id: formResponses.id });
			if (gone.length === 0) throwNotFoundError(FormMessages.NOT_FOUND);
			await tx
				.update(forms)
				.set({
					responseCount: sql`GREATEST(${forms.responseCount} - 1, 0)`,
					lastResponseAt: sql`(SELECT max(${formResponses.submittedAt}) FROM ${formResponses} WHERE ${formResponses.formId} = ${id})`,
				})
				.where(eq(forms.id, id));
		});
		void this.files.flushDeleting(id).catch(() => {});
	}

	async deleteAllResponses(ownerId: number, id: number) {
		await this.mustOwn(ownerId, id);
		await getDb().transaction(async (tx) => {
			await this.files.markResponses(tx, id);
			await tx.delete(formResponses).where(eq(formResponses.formId, id));
			await tx
				.update(forms)
				.set({ responseCount: 0, lastResponseAt: null })
				.where(eq(forms.id, id));
		});
		void this.files.flushDeleting(id).catch(() => {});
	}

	/* -------------------------------- public side -------------------------------- */

	private findPublished = async (slug: string): Promise<Form> => {
		const [row] = await getDb()
			.select()
			.from(forms)
			.where(
				and(
					eq(forms.slug, slug),
					eq(forms.status, "published"),
					isNull(forms.deletedAt),
				),
			)
			.limit(1);
		if (!row) throwNotFoundError(FormMessages.NOT_FOUND);
		return row!;
	};

	async publicGet(slug: string) {
		const f = await this.findPublished(slug);
		return {
			title: f.title,
			description: f.description,
			coverImageUrl: f.coverImageUrl,
			version: f.version,
			interactive: f.interactive,
			state: stateOf(f),
			definition: publicDefinition(f.definition),
		};
	}

	private hashIp = (ip: string) =>
		createHmac("sha256", config.livekit.ticketSecret)
			.update(`form-ip:${ip}`)
			.digest("hex");

	/** @info - Fixed window counters. Returns false once `limit` is passed. */
	private hit = async (key: string, limit: number, ttlSeconds: number) => {
		const redis = CacheService.getInstance().redis;
		const n = await redis.incr(key);
		if (n === 1) await redis.expire(key, ttlSeconds);
		return n <= limit;
	};

	/* ------------------------------- file uploads ------------------------------- */

	/** @info - Spec 2026-12-10 D12: one limit, per form per IP hash, counted on presign only
	 * (confirm and delete need a presigned id, so they are bounded by it). */
	async presignFile(
		slug: string,
		ip: string,
		body: { fieldId: string; name: string; size: number; type: string },
	) {
		const form = await this.findPublished(slug);
		if (
			!(await this.hit(
				`forms:rl:file:${form.id}:${this.hashIp(ip)}`,
				LIMITS.filePresignsPerFormPerHour,
				3600,
			))
		)
			throwRateLimitError(FormMessages.TOO_MANY_UPLOADS);
		this.assertOpen(form);
		const out = await this.files.presign(form, body);
		if (!out) throwRateLimitError(FormMessages.TOO_MANY_UPLOADS);
		return out;
	}

	async confirmFile(slug: string, fileId: string) {
		const form = await this.findPublished(slug);
		return this.files.confirm(form, fileId, () => this.assertOpen(form));
	}

	async discardFile(slug: string, fileId: string) {
		const form = await this.findPublished(slug);
		await this.files.discard(form, fileId);
	}

	async submit(
		slug: string,
		ip: string,
		body: {
			version: number;
			answers: Record<string, unknown>;
			idempotencyKey: string;
			hv_ref_x7?: string;
		},
	) {
		const form = await this.findPublished(slug);
		const ipHash = this.hashIp(ip);
		await this.rateLimit(form.id, ip);

		if (body.hv_ref_x7) {
			const redis = CacheService.getInstance().redis;
			await redis.incr(`forms:honeypot:${form.id}`);
			this.outcome("submit", form.id, 0, "honeypot");
			/* @info - Look exactly like a success, edit link included, so a bot learns nothing. */
			return {
				submitted: true,
				confirmationMessage: form.confirmationMessage,
				editToken: randomBytes(32).toString("base64url"),
				editableUntil: this.editableUntil(new Date()),
			};
		}

		this.assertOpen(form);

		const editToken = this.editTokenFor(form.id, body.idempotencyKey);
		const db = getDb();
		const { responseId, answers } = await this.safeWrite(() =>
			db.transaction(async (tx) => {
				/* @info - Lock the form row first, then validate against the definition as it is now:
				 * an instructor's type change (D6) and this submit cannot interleave, and a form
				 * unpublished while someone filled it answers 404, not 410. */
				const [locked] = await tx
					.select()
					.from(forms)
					.where(eq(forms.id, form.id))
					.for("update");
				if (locked?.status !== "published" || locked?.deletedAt)
					throwNotFoundError(FormMessages.NOT_FOUND);
				this.assertOpen(locked!);

				const checked = validateAnswers(
					locked!.definition,
					body.answers,
					body.version,
					locked!.version,
				);
				if (Object.keys(checked.errors).length > 0) {
					this.outcome(
						"submit",
						form.id,
						Object.keys(checked.answers).length,
						"invalid",
					);
					throw new FormFieldErrors(checked.errors);
				}

				/* @info - A replay of the same attempt is answered before files are looked at: they are
				 * attached to the first response by now, and a retry must stay a success. */
				const [again] = await tx
					.select({ id: formResponses.id })
					.from(formResponses)
					.where(
						and(
							eq(formResponses.formId, form.id),
							eq(formResponses.idempotencyKey, body.idempotencyKey),
						),
					)
					.limit(1);
				if (again) return { responseId: null, answers: checked.answers };

				/* @info - D9, D14: file answers are rewritten from the database here, inside the lock. */
				const resolved = await this.files.resolve(
					tx,
					locked!.definition,
					form.id,
					checked.answers,
					null,
				);
				checked.answers = resolved.answers;

				const inserted = await tx
					.insert(formResponses)
					.values({
						formId: form.id,
						answers: checked.answers,
						formVersion: Math.min(
							Math.max(Math.trunc(body.version) || 1, 1),
							locked!.version,
						),
						ipHash,
						idempotencyKey: body.idempotencyKey,
						editTokenHash: this.hashToken(editToken),
					})
					.onConflictDoNothing({
						target: [formResponses.formId, formResponses.idempotencyKey],
					})
					.returning({ id: formResponses.id });
				/* @info - A replay of the same attempt: no second row, no second count, same success. */
				if (inserted.length === 0)
					return { responseId: null, answers: checked.answers };
				await this.files.attach(tx, inserted[0]!.id, resolved.attach);

				await tx
					.update(forms)
					.set({
						responseCount: sql`${forms.responseCount} + 1`,
						lastResponseAt: sql`now()`,
					})
					.where(eq(forms.id, form.id));
				return { responseId: inserted[0]!.id, answers: checked.answers };
			}),
		);

		this.outcome(
			"submit",
			form.id,
			Object.keys(answers).length,
			responseId === null ? "replay" : "created",
		);
		if (responseId !== null && form.notifyOwner)
			void this.notifyOwner(form, responseId).catch(() => {});
		if (responseId !== null)
			void this.sendEditLink(form, responseId, answers, editToken).catch(
				() => {},
			);

		const [row] = await db
			.select({ submittedAt: formResponses.submittedAt })
			.from(formResponses)
			.where(eq(formResponses.editTokenHash, this.hashToken(editToken)))
			.limit(1);
		return {
			submitted: true,
			confirmationMessage: form.confirmationMessage,
			editToken,
			editableUntil: this.editableUntil(row?.submittedAt ?? new Date()),
		};
	}

	/* ------------------------------- edit response ------------------------------- */

	/**
	 * @info - D19. The token is derived, not stored: HMAC of the form id and the attempt's
	 * idempotency key, so a replayed submit gets the same token back and an emailed link stays
	 * valid. Only its SHA-256 sits in the database.
	 */
	private editTokenFor = (formId: number, idempotencyKey: string) =>
		createHmac("sha256", config.livekit.ticketSecret)
			.update(`form-edit:${formId}:${idempotencyKey}`)
			.digest("base64url");

	private hashToken = (token: string) =>
		createHash("sha256").update(token).digest("hex");

	private editableUntil = (submittedAt: Date) =>
		new Date(submittedAt.getTime() + LIMITS.editDays * 86_400_000);

	private rateLimit = async (formId: number, ip: string) => {
		const ipHash = this.hashIp(ip);
		const okForm = await this.hit(
			`forms:rl:f:${formId}:${ipHash}`,
			LIMITS.perIpPerFormPerHour,
			3600,
		);
		const okAll = await this.hit(
			`forms:rl:ip:${ipHash}`,
			LIMITS.perIpPerHour,
			3600,
		);
		if (!okForm || !okAll) throwRateLimitError(FormMessages.TOO_MANY_REQUESTS);
	};

	/** @info - The response a token opens: same form, inside 7 days, form published and not closed. */
	private findEditable = async (slug: string, ip: string, token: string) => {
		const form = await this.findPublished(slug);
		await this.rateLimit(form.id, ip);
		const [row] = await getDb()
			.select()
			.from(formResponses)
			.where(
				and(
					eq(formResponses.formId, form.id),
					eq(formResponses.editTokenHash, this.hashToken(token)),
				),
			)
			.limit(1);
		if (!row || this.editableUntil(row.submittedAt).getTime() <= Date.now())
			throwNotFoundError(FormMessages.EDIT_NOT_FOUND);
		if (stateOf(form) === "closed") throwGoneError(FormMessages.CLOSED);
		return { form, row: row! };
	};

	async editRead(slug: string, ip: string, token: string) {
		const { form, row } = await this.findEditable(slug, ip, token);
		const active = new Set(
			form.definition.sections.flatMap((s) => s.fields.map((f) => f.id)),
		);
		const answers = Object.fromEntries(
			Object.entries(row.answers).filter(([k]) => active.has(k)),
		);
		this.outcome("edit-read", form.id, Object.keys(answers).length, "ok");
		return {
			form: await this.publicGet(slug),
			answers,
			editableUntil: this.editableUntil(row.submittedAt),
		};
	}

	async editSave(
		slug: string,
		ip: string,
		body: { token: string; version: number; answers: Record<string, unknown> },
	) {
		const { form, row } = await this.findEditable(slug, ip, body.token);
		const answers = await this.safeWrite(() =>
			getDb().transaction(async (tx) => {
				const [locked] = await tx
					.select()
					.from(forms)
					.where(eq(forms.id, form.id))
					.for("update");
				if (locked?.status !== "published" || locked?.deletedAt)
					throwNotFoundError(FormMessages.EDIT_NOT_FOUND);
				if (stateOf(locked!) === "closed") throwGoneError(FormMessages.CLOSED);

				const checked = validateAnswers(
					locked!.definition,
					body.answers,
					body.version,
					locked!.version,
				);
				if (Object.keys(checked.errors).length > 0) {
					this.outcome(
						"edit-save",
						form.id,
						Object.keys(checked.answers).length,
						"invalid",
					);
					throw new FormFieldErrors(checked.errors);
				}

				const resolved = await this.files.resolve(
					tx,
					locked!.definition,
					form.id,
					checked.answers,
					row.id,
				);
				checked.answers = resolved.answers;
				await this.files.attach(tx, row.id, resolved.attach);
				await this.files.dropMissing(
					tx,
					row.id,
					locked!.definition,
					checked.answers,
				);

				/* @info - Answers to questions the instructor has since removed are not the
				 * respondent's to drop: they stay, and only the active questions are replaced. */
				const active = new Set(
					locked!.definition.sections.flatMap((s) => s.fields.map((f) => f.id)),
				);
				const kept = Object.fromEntries(
					Object.entries(row.answers).filter(([k]) => !active.has(k)),
				);
				await tx
					.update(formResponses)
					.set({
						answers: { ...kept, ...checked.answers } as Answers,
						formVersion: Math.min(
							Math.max(Math.trunc(body.version) || 1, 1),
							locked!.version,
						),
						editedAt: new Date(),
					})
					.where(eq(formResponses.id, row.id));
				return checked.answers;
			}),
		);
		void this.files.flushDeleting(form.id).catch(() => {});
		this.outcome("edit-save", form.id, Object.keys(answers).length, "saved");
		return {
			saved: true,
			confirmationMessage: form.confirmationMessage,
			editableUntil: this.editableUntil(row.submittedAt),
		};
	}

	/**
	 * @info - D20. Mail the edit link to the address the respondent typed in an email question,
	 * once per response. Capped per address per day and per form per hour so the public form can
	 * never be used to mail strangers in bulk; past a cap the thank-you page still shows the link.
	 */
	private sendEditLink = async (
		form: Form,
		responseId: number,
		answers: Answers,
		editToken: string,
	) => {
		const emailField = form.definition.sections
			.flatMap((s) => s.fields)
			.find((f) => f.type === "email" && typeof answers[f.id] === "string");
		if (!emailField) return;
		const to = String(answers[emailField.id]).toLowerCase();
		const day = new Date().toISOString().slice(0, 10);
		const hour = new Date().toISOString().slice(0, 13);
		/* @info - Broadest caps first, so a blocked send does not use up an address's allowance. */
		if (
			!(await this.hit(
				`forms:editmail:o:${form.ownerId}:${day}`,
				LIMITS.editLinkEmailsPerOwnerPerDay,
				86_400,
			)) ||
			!(await this.hit(
				`forms:editmail:f:${form.id}:${hour}`,
				LIMITS.editLinkEmailsPerFormPerHour,
				3600,
			))
		)
			return;
		const addressKey = createHash("sha256")
			.update(to)
			.digest("hex")
			.slice(0, 32);
		if (
			!(await this.hit(
				`forms:editmail:a:${addressKey}:${day}`,
				LIMITS.editLinkEmailsPerAddressPerDay,
				86_400,
			))
		)
			return;

		await EmailQueueService.getInstance().add(EmailJobNames.FORM_EDIT_LINK, {
			message: { to, subject: `Your response to "${form.title}"` },
			template: EmailTemplates.FORM_EDIT_LINK as any,
			locals: {
				formTitle: form.title,
				editUrl: `${config.siteUrl}/f/${form.slug}/edit#${editToken}`,
				editDays: LIMITS.editDays,
			},
			identifier: `form-${form.id}`,
			idempotencyKey: `form-edit-link-${responseId}`,
		});
	};

	private assertOpen = (f: Pick<Form, "closesAt" | "responseCount">) => {
		const state = stateOf(f);
		if (state === "closed") throwGoneError(FormMessages.CLOSED);
		if (state === "full") throwGoneError(FormMessages.FULL);
	};

	/* ---------------------------------- email ---------------------------------- */

	/**
	 * @info - Never carries an answer. The first 10 in a clock hour send one email each; the 11th
	 * sends a single "responses are arriving fast" notice and the rest of that hour send
	 * nothing, so a bot cannot fill an inbox. Keys make every send once-only for a week.
	 */
	private notifyOwner = async (form: Form, responseId: number) => {
		const now = new Date();
		const bucket = now.toISOString().slice(0, 13).replace(/\D/g, "");
		const redis = CacheService.getInstance().redis;
		const key = `forms:mail:${form.id}:${bucket}`;
		const n = await redis.incr(key);
		if (n === 1) await redis.expire(key, 7200);
		if (n > LIMITS.instantEmailsPerHour + 1) return;
		const burst = n === LIMITS.instantEmailsPerHour + 1;

		const [owner] = await getDb()
			.select({ email: users.email, firstName: users.firstName })
			.from(users)
			.where(eq(users.id, form.ownerId))
			.limit(1);
		if (!owner?.email) return;

		await EmailQueueService.getInstance().add(EmailJobNames.FORM_RESPONSE, {
			message: {
				to: owner.email,
				subject: burst
					? `Responses are arriving fast on "${form.title}"`
					: `New response on "${form.title}"`,
			},
			template: EmailTemplates.FORM_RESPONSE as any,
			locals: {
				firstName: owner.firstName,
				formTitle: form.title,
				burst,
				totalResponses: form.responseCount + 1,
				responsesUrl: `${config.siteUrl}/dashboard/forms/${form.id}`,
			},
			identifier: `form-${form.id}`,
			idempotencyKey: burst
				? `form-summary-${form.id}-${bucket}`
				: `form-response-${responseId}`,
		});
	};
}
