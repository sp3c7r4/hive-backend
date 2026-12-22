/** @info - A cell starting with these is a formula to Excel and Sheets. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * @info - Two rules, both learned the hard way with exports:
 * 1. Quote a cell holding a comma, a quote or a newline, doubling inner quotes,
 *    or the reader sees the wrong number of columns.
 * 2. Prefix a leading `=`, `+`, `-` or `@` with an apostrophe so the spreadsheet
 *    shows text instead of running it.
 */
export const csvCell = (value: string | number | null | undefined) => {
	const text = value == null ? "" : String(value);
	const safe = FORMULA_START.test(text) ? `'${text}` : text;
	return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const toCsv = (header: string[], rows: (string | number | null)[][]) =>
	[header.join(","), ...rows.map((row) => row.map(csvCell).join(",")), ""].join(
		"\r\n",
	);

const NAME_MAX = 80;

/**
 * @info - Download name from a title, e.g. `Class-registration-responses.csv`.
 * The same rule lives in the frontend `export-download.ts`; both read the
 * fixtures in tests/export-file-name.test.ts and scripts/check-forms.mjs.
 */
export const exportFileName = (title: string, suffix: string) => {
	const stem = [
		...title
			// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
			.replace(/[<>:"/\\|?*\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
			.replace(/[\s_-]+/g, "-")
			.replace(/^-+|-+$/g, ""),
	]
		.slice(0, NAME_MAX)
		.join("")
		.replace(/-+$/, "");
	return `${stem || "form"}-${suffix}.csv`;
};
