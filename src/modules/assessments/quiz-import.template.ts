import * as XLSX from "xlsx";
import { IMPORT_COLUMNS } from "./quiz-import.rows";

/**
 * @info - The template is generated from `IMPORT_COLUMNS`, the same list the importer
 * checks the header against, so a downloaded template cannot teach a header the import
 * would then refuse. One example row only: any more and instructors edit the examples
 * instead of deleting them.
 */

export type TemplateFormat = "csv" | "xlsx";

const EXAMPLE_ROW = [
	"What is the capital of Nigeria?",
	"multiple",
	"Abuja",
	"Lagos|Abuja|Kano",
	"Abuja became the capital in 1991.",
	"1",
];

export interface BuiltTemplate {
	buffer: Buffer;
	contentType: string;
	filename: string;
}

export const buildImportTemplate = (format: TemplateFormat): BuiltTemplate => {
	if (format === "xlsx") {
		const sheet = XLSX.utils.aoa_to_sheet([[...IMPORT_COLUMNS], EXAMPLE_ROW]);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		return {
			buffer: XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer,
			contentType:
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			filename: "hive-question-template.xlsx",
		};
	}

	/* @info - Quotes keep a comma inside a cell from starting a new column; the example
	 * row has one, so the template demonstrates the rule it relies on. */
	const cell = (value: string) =>
		/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

	return {
		buffer: Buffer.from(
			[IMPORT_COLUMNS.join(","), EXAMPLE_ROW.map(cell).join(","), ""].join(
				"\r\n",
			),
			"utf8",
		),
		contentType: "text/csv; charset=utf-8",
		filename: "hive-question-template.csv",
	};
};
