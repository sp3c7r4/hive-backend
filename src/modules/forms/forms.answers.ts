import { FormMessages } from "./forms.message";
import {
	type Answers,
	type AnswerValue,
	type FormDefinition,
	type FormField,
	LIMITS,
} from "./forms.types";

const stripHtml = (s: string) => s.replace(/<[^>]*>/g, "").trim();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[0-9+()\-\s]{5,30}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;

const validDate = (s: string) => {
	if (!DATE.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
};

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const isEmpty = (v: unknown) =>
	v === undefined ||
	v === null ||
	v === "" ||
	(isObject(v) &&
		!("id" in v && v.id) &&
		!("other" in v && v.other) &&
		!(Array.isArray(v.ids) && v.ids.length > 0) &&
		!(Array.isArray(v.files) && v.files.length > 0));

/**
 * @info - Checks a submit against the form as it is now, but judged from the respondent's own
 * version (clamped to 1..current, so a made-up number cannot reach past what exists):
 *  - a field added after their version is not required of them;
 *  - a field made required after their version is not required of them;
 *  - an option archived after their version is still accepted.
 * Archived fields and unknown ids are ignored. Returns the cleaned answers, or `errors`
 * keyed by field id.
 */
export const validateAnswers = (
	def: FormDefinition,
	raw: unknown,
	submittedVersion: number,
	currentVersion: number,
): { answers: Answers; errors: Record<string, string> } => {
	const version = Math.min(
		Math.max(Math.trunc(Number(submittedVersion)) || 1, 1),
		currentVersion,
	);
	const input = isObject(raw) ? raw : {};
	const answers: Answers = {};
	const errors: Record<string, string> = {};

	for (const field of def.sections.flatMap((s) => s.fields)) {
		const value = input[field.id];
		if (isEmpty(value)) {
			const excused =
				field.addedAtVersion > version ||
				(field.requiredSinceVersion ?? field.addedAtVersion) > version;
			if (field.required && !excused) errors[field.id] = FormMessages.REQUIRED;
			continue;
		}
		const parsed = parseValue(field, value, version);
		if (parsed === null) errors[field.id] = FormMessages.INVALID;
		else answers[field.id] = parsed;
	}
	return { answers, errors };
};

const optionOk = (field: FormField, id: unknown, version: number) => {
	if (typeof id !== "string") return false;
	const o = field.options?.find((x) => x.id === id);
	if (!o) return false;
	return !o.archived || (o.archivedAtVersion ?? 0) > version;
};

/** @info - Limits are in characters as a person counts them: an emoji is one, not two UTF-16 units. */
const chars = (t: string) => [...t].length;

const parseValue = (
	field: FormField,
	value: unknown,
	version: number,
): AnswerValue | null => {
	switch (field.type) {
		case "short_text": {
			if (typeof value !== "string") return null;
			const t = stripHtml(value);
			return chars(t) <= LIMITS.shortText ? t : null;
		}
		case "long_text": {
			if (typeof value !== "string") return null;
			const t = stripHtml(value);
			return chars(t) <= LIMITS.longText ? t : null;
		}
		case "email":
			return typeof value === "string" &&
				chars(value) <= LIMITS.email &&
				EMAIL.test(value.trim())
				? value.trim()
				: null;
		case "phone":
			return typeof value === "string" && PHONE.test(value.trim())
				? value.trim()
				: null;
		case "date":
			return typeof value === "string" && validDate(value) ? value : null;
		case "linear_scale": {
			const n = value;
			const { min = 1, max = 5 } = field.scale ?? {};
			return typeof n === "number" &&
				Number.isInteger(n) &&
				n >= min &&
				n <= max
				? n
				: null;
		}
		case "multiple_choice":
		case "dropdown": {
			if (!isObject(value)) return null;
			if (typeof value.other === "string" && value.other && field.allowOther) {
				const t = stripHtml(value.other);
				return t && chars(t) <= LIMITS.other ? { other: t } : null;
			}
			return optionOk(field, value.id, version)
				? { id: value.id as string }
				: null;
		}
		case "checkboxes": {
			if (!isObject(value)) return null;
			const ids = Array.isArray(value.ids) ? value.ids : [];
			if (!ids.every((id) => optionOk(field, id, version))) return null;
			if (new Set(ids).size !== ids.length) return null;
			let other: string | undefined;
			if (typeof value.other === "string" && value.other) {
				if (!field.allowOther) return null;
				other = stripHtml(value.other);
				if (!other || chars(other) > LIMITS.other) return null;
			}
			if (ids.length === 0 && !other) return null;
			return { ids: ids as string[], ...(other ? { other } : {}) };
		}
		case "file_upload": {
			/* @info - Only ids are read. name, size and type are filled from the database in the
			 * response transaction (D9); this checks shape and count. */
			if (!isObject(value) || !Array.isArray(value.files)) return null;
			const max = field.files?.max ?? 1;
			const ids = value.files.map((f) => (isObject(f) ? f.id : undefined));
			if (ids.length === 0 || ids.length > max) return null;
			if (!ids.every((i) => typeof i === "string" && PUBLIC_ID.test(i)))
				return null;
			if (new Set(ids).size !== ids.length) return null;
			return { files: (ids as string[]).map((id) => ({ id })) };
		}
		default:
			return null;
	}
};
