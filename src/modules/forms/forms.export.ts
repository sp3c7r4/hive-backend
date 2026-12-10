import { config } from "@/config";
import type { Form } from "./forms.model";
import type { Answers, FormField } from "./forms.types";

/** @info - A cell that starts with one of these runs as a formula in Excel and Sheets, so it
 * gets an apostrophe in front. The same rule the community export uses. */
const safe = (value: string) =>
	/^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
const quote = (value: string) => `"${safe(value).replace(/"/g, '""')}"`;

/** @info - One printable string per answer, so the table, the CSV and the summary agree. */
export const answerText = (field: FormField, answers: Answers): string => {
	const v = answers[field.id];
	if (v === undefined || v === null) return "";
	const label = (id: string) => {
		const o = field.options?.find((x) => x.id === id);
		return o ? (o.archived ? `${o.label} (removed)` : o.label) : id;
	};
	if (typeof v === "string" || typeof v === "number") return String(v);
	/* @info - D11: each file is its name and a link to the owner-only page that signs a fresh URL. */
	if ("files" in v)
		return v.files
			.map(
				(f) =>
					`${f.name ?? "file"}: ${config.siteUrl}/dashboard/forms/files/${f.id}`,
			)
			.join(" | ");
	if ("ids" in v)
		return [
			...v.ids.map(label),
			...(v.other ? [`Other: ${v.other}`] : []),
		].join("; ");
	if ("other" in v) return `Other: ${v.other}`;
	return label(v.id);
};

export const buildCsv = (
	form: Form,
	rows: { submittedAt: Date; answers: Answers }[],
	includeRemoved: boolean,
): string => {
	const fields = [
		...form.definition.sections.flatMap((s) => s.fields),
		...(includeRemoved ? (form.definition.archivedFields ?? []) : []),
	];
	const header = ["Submitted at", ...fields.map((f) => f.label)].map(quote);
	const lines = rows.map((r) =>
		[
			r.submittedAt.toISOString(),
			...fields.map((f) => answerText(f, r.answers)),
		]
			.map(quote)
			.join(","),
	);
	return [header.join(","), ...lines].join("\n");
};

type OptionTally = {
	id: string;
	label: string;
	archived: boolean;
	count: number;
};

export const buildSummary = (form: Form, rows: { answers: Answers }[]) => {
	const all = [
		...form.definition.sections.flatMap((s) => s.fields),
		...(form.definition.archivedFields ?? []).map((f) => ({
			...f,
			archived: true,
		})),
	];
	return {
		total: rows.length,
		fields: all.map((f) => {
			const answered = rows.filter((r) => r.answers[f.id] !== undefined);
			const base = {
				id: f.id,
				label: f.label,
				type: f.type,
				archived: Boolean(f.archived),
				answered: answered.length,
			};
			if (f.options) {
				const tally = new Map<string, OptionTally>(
					f.options.map((o) => [
						o.id,
						{
							id: o.id,
							label: o.label,
							archived: Boolean(o.archived),
							count: 0,
						},
					]),
				);
				let other = 0;
				for (const r of answered) {
					const v = r.answers[f.id] as Record<string, unknown>;
					if (typeof v.id === "string") tally.get(v.id)!.count += 1;
					if (Array.isArray(v.ids))
						for (const id of v.ids as string[]) {
							const t = tally.get(id);
							if (t) t.count += 1;
						}
					if (typeof v.other === "string" && v.other) other += 1;
				}
				return { ...base, options: [...tally.values()], other };
			}
			if (f.type === "linear_scale") {
				const nums = answered.map((r) => r.answers[f.id] as number);
				const dist: Record<string, number> = {};
				for (const n of nums) dist[n] = (dist[n] ?? 0) + 1;
				return {
					...base,
					average: nums.length
						? nums.reduce((a, b) => a + b, 0) / nums.length
						: null,
					distribution: dist,
				};
			}
			if (f.type === "file_upload") {
				const files = answered.reduce((n, r) => {
					const v = r.answers[f.id];
					return (
						n +
						(v && typeof v === "object" && "files" in v ? v.files.length : 0)
					);
				}, 0);
				return { ...base, files };
			}
			return base;
		}),
	};
};
