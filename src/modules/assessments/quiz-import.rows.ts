import { QuizQuestionType } from "@/enums";

/**
 * @info - A CSV or XLSX row becomes a question here and nowhere else, so the rules an
 * instructor can hit are all in one pure function: no database, no Hono, no file
 * handling. The service reads the file, this decides, the service writes.
 *
 * Cells are normalised once (`String(v ?? "").trim()`) because the two readers disagree
 * about types: a CSV gives strings, a workbook gives numbers and real booleans, and both
 * give null for an empty cell.
 */

/** The header row, in the order the template writes it. Header order is not enforced. */
export const IMPORT_COLUMNS = [
	"question",
	"type",
	"answer",
	"options",
	"explanation",
	"points",
] as const;

export const MAX_IMPORT_ROWS = 500;

/** How many row errors a response carries. The rest are counted, not listed. */
export const MAX_IMPORT_ERRORS = 50;

/** The answer column is varchar(500): longer text previews fine and dies in SQL. */
export const MAX_ANSWER_LENGTH = 500;

/** A multiple choice row can carry at most this many options (D10). */
export const MAX_OPTIONS = 10;

/** @info - The file processors attach the spreadsheet's own row number under this key,
 * so an error can say "row 7" and mean the row Excel shows as 7. */
export const ROW_NUMBER_KEY = "__row";

export interface ImportedQuestion {
	type: QuizQuestionType;
	text: string;
	options: string[] | null;
	correctAnswer: string;
	explanation: string | null;
	points: number;
}

export interface MappedQuestion {
	row: number;
	question: ImportedQuestion;
}

export interface RowError {
	row: number;
	field: (typeof IMPORT_COLUMNS)[number];
	message: string;
}

const cell = (value: unknown): string => String(value ?? "").trim();

const isQuestionType = (value: string): value is QuizQuestionType =>
	Object.values(QuizQuestionType).includes(value as QuizQuestionType);

/**
 * Reads one row. Returns either a question or the errors that stopped it, never both,
 * so a half-mapped row can never reach the database.
 */
const mapRow = (
	row: Record<string, unknown>,
	rowNumber: number,
): { question?: ImportedQuestion; errors: RowError[] } => {
	/* @info - An entirely empty row is padding, common in Excel exports. It is neither
	 * a question nor a mistake, and skipping it keeps later row numbers in place. The
	 * row number itself is not a cell. */
	const isBlank = Object.entries(row)
		.filter(([key]) => key !== ROW_NUMBER_KEY)
		.every(([, value]) => cell(value) === "");
	if (isBlank) return { errors: [] };

	const errors: RowError[] = [];
	const push = (field: RowError["field"], message: string) =>
		errors.push({ row: rowNumber, field, message });

	const text = cell(row.question);
	if (!text) push("question", "question is required");

	const rawType = cell(row.type).toLowerCase() || QuizQuestionType.MULTIPLE;
	if (!isQuestionType(rawType)) {
		push("type", "type must be multiple, truefalse or fillblank");
		return { errors };
	}

	const optionsCell = cell(row.options);
	let options: string[] | null = null;
	let correctAnswer = cell(row.answer);

	if (rawType === QuizQuestionType.TRUEFALSE) {
		/* @info - The editor stores lowercase "true"/"false" with no options, the
		 * student screen answers with lowercase, and grading compares strings exactly.
		 * Storing the editor's shape is what makes an imported question grade and
		 * pre-fill the edit form correctly. */
		options = [];
		correctAnswer = correctAnswer.toLowerCase();
		if (correctAnswer !== "true" && correctAnswer !== "false") {
			push("answer", "answer must be TRUE or FALSE");
		}
	} else if (rawType === QuizQuestionType.MULTIPLE) {
		/* @info - Pipe separates the options and there is no escape syntax yet, so an
		 * escaped pipe is refused rather than silently split into two options. */
		if (optionsCell.includes("\\|")) {
			push("options", "options are separated by | and cannot contain one");
		}
		const choices = optionsCell
			.split("|")
			.map((choice) => choice.trim())
			.filter((choice) => choice.length > 0);
		const unique = [...new Set(choices)];
		if (unique.length !== choices.length) {
			push("options", "options cannot repeat");
		}
		if (unique.length < 2) {
			push("options", "a multiple choice question needs at least two options");
		} else if (unique.length > MAX_OPTIONS) {
			push(
				"options",
				`a multiple choice question can have at most ${MAX_OPTIONS} options`,
			);
		} else {
			options = unique;
		}
		if (!correctAnswer) {
			push("answer", "answer is required");
		} else if (!choices.includes(correctAnswer)) {
			push("answer", "answer must match one of the options exactly");
		}
	} else {
		/* fillblank: no options at all, and the answer is free text. */
		if (optionsCell) {
			push("options", "a fill in the blank question cannot have options");
		}
		if (!correctAnswer) push("answer", "answer is required");
	}

	/* @info - The column is varchar(500). Checking here turns a database error into a
	 * row the instructor can fix, and preview and import share the check. */
	if (correctAnswer.length > MAX_ANSWER_LENGTH) {
		push(
			"answer",
			`answer is longer than ${MAX_ANSWER_LENGTH} characters`,
		);
	}

	const rawPoints = cell(row.points);
	const points = rawPoints === "" ? 1 : Number(rawPoints);
	if (!Number.isInteger(points) || points < 1 || points > 100) {
		push("points", "points must be a whole number from 1 to 100");
	}

	if (errors.length > 0) return { errors };

	const explanation = cell(row.explanation);

	return {
		errors,
		question: {
			type: rawType,
			text,
			options,
			correctAnswer,
			explanation: explanation === "" ? null : explanation,
			points,
		},
	};
};

/**
 * Maps every row, collecting errors instead of stopping at the first one: the instructor
 * gets the whole list in one pass. A row with any error contributes no question.
 *
 * Row numbers are the ones the spreadsheet shows: the header row is 1, so the first
 * data row is 2 by default. A row that carries its own number (a workbook row whose
 * parser tracked it) keeps it.
 */
export function parseQuestionRows(
	rows: Record<string, unknown>[],
	{ firstRow = 2 }: { firstRow?: number } = {},
): {
	questions: MappedQuestion[];
	errors: RowError[];
} {
	const questions: MappedQuestion[] = [];
	const errors: RowError[] = [];

	for (const [index, row] of rows.entries()) {
		const reported = row[ROW_NUMBER_KEY];
		const rowNumber =
			typeof reported === "number" ? reported : firstRow + index;
		const mapped = mapRow(row, rowNumber);
		if (mapped.question)
			questions.push({ row: rowNumber, question: mapped.question });
		else errors.push(...mapped.errors);
	}

	return { questions, errors };
}
