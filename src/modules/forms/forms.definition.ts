import {
	throwBadRequestError,
	throwConflictError,
} from "@/helpers/errors/throw-errors";
import { FILE_KINDS } from "./forms.files";
import { FormMessages } from "./forms.message";
import {
	CHOICE_TYPES,
	FIELD_TYPES,
	type FormDefinition,
	type FormField,
	type FormOption,
	LIMITS,
	sameShape,
} from "./forms.types";

const ID = /^[a-z0-9]{12}$/;

const activeFieldsOf = (d: FormDefinition) =>
	d.sections.flatMap((s) => s.fields);

/**
 * @info - Turns what the builder sent into what is stored. Pure: the service reads the old
 * definition and the response count, calls this, and writes the result.
 *
 * - Ids come from the client (so the builder has a stable key at once) and are checked here:
 *   format, unique, never reused after a removal.
 * - Version stamps (`addedAtVersion`, `requiredSinceVersion`, `archivedAtVersion`) are the
 *   server's; whatever the client sent for them is dropped.
 * - A removed field moves to `archivedFields` and a removed option stays in its field flagged
 *   archived, so answers already stored keep something to point at.
 * - A field that has answers (`answered`) keeps its answer shape: a type change outside the
 *   same-shape list, or a scale range change, answers 409. The builder replaces such a field
 *   with a new id instead (D6), so this only fires for a buggy or stale client.
 */
export const reconcileDefinition = (
	existing: FormDefinition | null,
	incoming: FormDefinition,
	newVersion: number,
	answered: ReadonlySet<string>,
): FormDefinition => {
	if (incoming.sections.length > LIMITS.sections)
		throwBadRequestError(
			`A form can have at most ${LIMITS.sections} sections.`,
		);
	if (activeFieldsOf(incoming).length > LIMITS.activeFields)
		throwBadRequestError(
			`A form can have at most ${LIMITS.activeFields} questions.`,
		);

	const oldActive = new Map(
		(existing ? activeFieldsOf(existing) : []).map((f) => [f.id, f]),
	);
	const oldArchived = new Map(
		(existing?.archivedFields ?? []).map((f) => [f.id, f]),
	);

	const seenSections = new Set<string>();
	const seenFields = new Set<string>();

	const sections = incoming.sections.map((section) => {
		if (!ID.test(section.id) || seenSections.has(section.id))
			throwBadRequestError("A section has an invalid or repeated id.");
		seenSections.add(section.id);

		const fields = section.fields.map((raw) => {
			if (!ID.test(raw.id) || seenFields.has(raw.id))
				throwBadRequestError("A question has an invalid or repeated id.");
			seenFields.add(raw.id);
			if (oldArchived.has(raw.id)) throwBadRequestError(FormMessages.ID_REUSED);
			if (!FIELD_TYPES.includes(raw.type))
				throwBadRequestError("A question has an unknown type.");
			if (raw.label.length > LIMITS.label)
				throwBadRequestError("A question label is too long.");

			const old = oldActive.get(raw.id);
			if (old && answered.has(raw.id)) {
				if (!sameShape(old.type, raw.type))
					throwConflictError(FormMessages.TYPE_LOCKED);
				if (
					old.type === "linear_scale" &&
					(old.scale?.min !== raw.scale?.min ||
						old.scale?.max !== raw.scale?.max)
				)
					throwConflictError(FormMessages.SCALE_LOCKED);
			}

			const field: FormField = {
				id: raw.id,
				type: raw.type,
				label: raw.label,
				required: Boolean(raw.required),
				addedAtVersion: old?.addedAtVersion ?? newVersion,
			};
			if (raw.helpText) field.helpText = raw.helpText;
			if (field.required)
				field.requiredSinceVersion = old?.required
					? (old.requiredSinceVersion ?? old.addedAtVersion)
					: newVersion;

			if (CHOICE_TYPES.includes(raw.type)) {
				field.allowOther = Boolean(raw.allowOther);
				field.options = reconcileOptions(
					old?.options ?? [],
					raw.options ?? [],
					newVersion,
				);
			}
			if (raw.type === "linear_scale") {
				const min = raw.scale?.min ?? 1;
				const max = raw.scale?.max ?? 5;
				if (
					!Number.isInteger(min) ||
					!Number.isInteger(max) ||
					min >= max ||
					max - min > 10
				)
					throwBadRequestError(
						"A scale needs a whole-number range of at most 11 steps.",
					);
				field.scale = {
					min,
					max,
					...(raw.scale?.minLabel ? { minLabel: raw.scale.minLabel } : {}),
					...(raw.scale?.maxLabel ? { maxLabel: raw.scale.maxLabel } : {}),
				};
			}
			if (raw.type === "file_upload") {
				const kinds = raw.files?.kinds ?? [];
				const max = raw.files?.max;
				if (
					kinds.length === 0 ||
					new Set(kinds).size !== kinds.length ||
					!kinds.every((k) => (FILE_KINDS as readonly string[]).includes(k)) ||
					!Number.isInteger(max) ||
					(max as number) < 1 ||
					(max as number) > LIMITS.maxFilesPerField
				)
					throwBadRequestError(
						`A file question needs at least one file type and 1 to ${LIMITS.maxFilesPerField} files.`,
					);
				field.files = { kinds, max: max as number };
			}
			return field;
		});

		return {
			id: section.id,
			title: section.title,
			...(section.description ? { description: section.description } : {}),
			fields,
		};
	});

	/* @info - Anything active before and absent now was removed: archive it, never drop it. */
	const archivedFields = [...(existing?.archivedFields ?? [])];
	for (const [id, field] of oldActive)
		if (!seenFields.has(id)) archivedFields.push({ ...field, archived: true });

	return { sections, archivedFields };
};

const reconcileOptions = (
	old: FormOption[],
	incoming: FormOption[],
	newVersion: number,
): FormOption[] => {
	const oldById = new Map(old.map((o) => [o.id, o]));
	const seen = new Set<string>();
	const active = incoming.map((raw) => {
		if (!ID.test(raw.id) || seen.has(raw.id))
			throwBadRequestError("An option has an invalid or repeated id.");
		seen.add(raw.id);
		if (oldById.get(raw.id)?.archived)
			throwBadRequestError(FormMessages.ID_REUSED);
		if (raw.label.length > LIMITS.label)
			throwBadRequestError("An option label is too long.");
		return { id: raw.id, label: raw.label };
	});
	if (active.length > LIMITS.options)
		throwBadRequestError(
			`A question can have at most ${LIMITS.options} options.`,
		);

	const archived = old
		.filter((o) => !seen.has(o.id))
		.map((o) =>
			o.archived ? o : { ...o, archived: true, archivedAtVersion: newVersion },
		);
	return [...active, ...archived];
};

/** @info - What a respondent may see: no archived fields, no archived options. */
export const publicDefinition = (d: FormDefinition): FormDefinition => ({
	sections: d.sections.map((s) => ({
		...s,
		fields: s.fields.map((f) =>
			f.options ? { ...f, options: f.options.filter((o) => !o.archived) } : f,
		),
	})),
});

export const countFields = (d: FormDefinition) => activeFieldsOf(d).length;

/**
 * @info - The ids of existing fields whose type or scale range this edit would change in a way
 * that alters the answer shape. Only these need the "does it have answers?" read.
 */
export const shapeChanges = (
	existing: FormDefinition,
	incoming: FormDefinition,
): string[] => {
	const old = new Map(activeFieldsOf(existing).map((f) => [f.id, f]));
	return activeFieldsOf(incoming)
		.filter((f) => {
			const before = old.get(f.id);
			if (!before) return false;
			if (!sameShape(before.type, f.type)) return true;
			return (
				before.type === "linear_scale" &&
				(before.scale?.min !== f.scale?.min ||
					before.scale?.max !== f.scale?.max)
			);
		})
		.map((f) => f.id);
};
