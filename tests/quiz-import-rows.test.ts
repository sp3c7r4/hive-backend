import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CSVProcessor } from "@/helpers/file-processor";
import { parseQuestionRows } from "@/modules/assessments/quiz-import.rows";

/**
 * @info - The mapper is the only place a spreadsheet becomes a question, so these
 * cases are written against what an instructor can actually put in a cell, not against
 * the implementation: the sample file that ships as the template, the cell types Excel
 * and CSV hand back (numbers, booleans, blanks), and one case per way a row can be wrong.
 *
 * No database: this file stays pure so it runs in milliseconds and can fail for exactly
 * one reason.
 */

const HEADERS = [
	"question",
	"type",
	"answer",
	"options",
	"explanation",
	"points",
];

const sample = readFileSync(
	new URL("./fixtures/quiz-import-example.csv", import.meta.url),
);

const mapRows = (rows: Record<string, unknown>[]) => parseQuestionRows(rows);

const oneRow = (cells: Record<string, unknown>) =>
	mapRows([{ question: "What?", type: "fillblank", answer: "x", ...cells }]);

describe("the example file that ships as the template", () => {
	it("maps to 8 questions worth 12 points with no errors", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions, errors } = mapRows(rows);

		expect(errors).toEqual([]);
		expect(questions).toHaveLength(8);
		expect(questions.reduce((sum, q) => sum + q.question.points, 0)).toBe(12);
	});

	it("keeps the type, options and answer of a multiple choice row", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions } = mapRows(rows);

		expect(questions[0]?.question).toMatchObject({
			type: "multiple",
			options: ["Lagos", "Abuja", "Kano", "Ibadan"],
			correctAnswer: "Abuja",
		});
	});

	it("stores a true or false row the way the editor does", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions } = mapRows(rows);

		expect(questions[3]?.question).toMatchObject({
			type: "truefalse",
			options: [],
			correctAnswer: "true",
		});
	});

	it("keeps a quoted question that contains commas", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions } = mapRows(rows);

		expect(questions[2]?.question.text).toBe(
			"True or false: HTTP is stateless by design.",
		);
	});

	it("leaves a fill in the blank question without options", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions } = mapRows(rows);

		expect(questions[4]?.question).toMatchObject({
			type: "fillblank",
			options: null,
			correctAnswer: "install",
		});
	});

	it("keeps an empty explanation as null", async () => {
		const rows = await CSVProcessor<Record<string, unknown>>({
			file: sample,
			headerEnabled: true,
			headers: HEADERS,
		});

		const { questions } = mapRows(rows);

		expect(questions[1]?.question.explanation).toBeNull();
	});
});

describe("points", () => {
	it("reads a number from a workbook", () => {
		expect(oneRow({ points: 2 }).questions[0]?.question.points).toBe(2);
	});

	it("reads a number from a CSV cell", () => {
		expect(oneRow({ points: "3" }).questions[0]?.question.points).toBe(3);
	});

	it("defaults a blank cell to 1, never 0", () => {
		expect(oneRow({ points: "" }).questions[0]?.question.points).toBe(1);
		expect(oneRow({ points: null }).questions[0]?.question.points).toBe(1);
		expect(oneRow({}).questions[0]?.question.points).toBe(1);
	});

	it.each([0, -1, 1.5, 101, "two"])("refuses %s", (points) => {
		const { errors, questions } = oneRow({ points });

		expect(questions).toEqual([]);
		expect(errors[0]).toMatchObject({ field: "points" });
	});
});

describe("true or false", () => {
	it.each(["true", "TRUE", "True", true])("stores %s as true", (answer) => {
		const { errors, questions } = oneRow({ type: "truefalse", answer });

		expect(errors).toEqual([]);
		expect(questions[0]?.question.correctAnswer).toBe("true");
		expect(questions[0]?.question.options).toEqual([]);
	});

	it.each(["false", "FALSE", false])("stores %s as false", (answer) => {
		const { errors, questions } = oneRow({ type: "truefalse", answer });

		expect(errors).toEqual([]);
		expect(questions[0]?.question.correctAnswer).toBe("false");
		expect(questions[0]?.question.options).toEqual([]);
	});

	it("refuses an answer that is neither", () => {
		const { errors } = oneRow({ type: "truefalse", answer: "maybe" });

		expect(errors[0]).toMatchObject({ field: "answer" });
	});
});

describe("multiple choice", () => {
	it("refuses a single option", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "Only",
			answer: "Only",
		});

		expect(errors[0]).toMatchObject({ field: "options" });
	});

	it("refuses duplicate options", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|B|A",
			answer: "B",
		});

		expect(errors[0]).toMatchObject({ field: "options" });
	});

	it("refuses a row whose duplicates leave fewer than two options", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|A",
			answer: "A",
		});

		expect(errors[0]).toMatchObject({ field: "options" });
	});

	it("refuses an answer that is not one of the options", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|B",
			answer: "C",
		});

		expect(errors[0]).toMatchObject({ field: "answer" });
	});

	it("accepts up to ten options", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|B|C|D|E|F|G|H|I|J",
			answer: "A",
		});

		expect(errors).toEqual([]);
	});

	it("refuses eleven options", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|B|C|D|E|F|G|H|I|J|K",
			answer: "A",
		});

		expect(errors[0]).toMatchObject({ field: "options" });
	});

	it("refuses an answer that differs in case only", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "Abuja|Lagos",
			answer: "abuja",
		});

		expect(errors[0]).toMatchObject({ field: "answer" });
	});

	it("drops empty entries between pipes", () => {
		const { questions } = oneRow({
			type: "multiple",
			options: " A || B |",
			answer: "A",
		});

		expect(questions[0]?.question.options).toEqual(["A", "B"]);
	});

	it("refuses an option that contains the separator", () => {
		const { errors } = oneRow({
			type: "multiple",
			options: "A|B|C \\| D",
			answer: "A",
		});

		expect(errors.some((e) => e.field === "options")).toBe(true);
	});
});

describe("fill in the blank", () => {
	it("refuses options", () => {
		const { errors } = oneRow({
			type: "fillblank",
			options: "A|B",
			answer: "A",
		});

		expect(errors[0]).toMatchObject({ field: "options" });
	});
});

describe("common rules", () => {
	it("refuses an empty question", () => {
		const { errors } = oneRow({ question: "   " });

		expect(errors[0]).toMatchObject({ field: "question" });
	});

	it("refuses an empty answer", () => {
		const { errors } = oneRow({ answer: "" });

		expect(errors[0]).toMatchObject({ field: "answer" });
	});

	it("refuses an unknown type", () => {
		const { errors } = oneRow({ type: "essay" });

		expect(errors[0]).toMatchObject({ field: "type" });
	});

	it("accepts the type in any case", () => {
		const { errors, questions } = oneRow({
			type: "MULTIPLE",
			options: "A|B",
			answer: "A",
		});

		expect(errors).toEqual([]);
		expect(questions[0]?.question.type).toBe("multiple");
	});

	it("trims every cell", () => {
		const { questions } = oneRow({
			question: "  What is 2+2?  ",
			answer: "  4  ",
			explanation: "  because  ",
		});

		expect(questions[0]?.question).toMatchObject({
			text: "What is 2+2?",
			correctAnswer: "4",
			explanation: "because",
		});
	});

	it("refuses an answer longer than 500 characters", () => {
		const { errors } = oneRow({ answer: "x".repeat(501) });

		expect(errors[0]).toMatchObject({ field: "answer" });
	});

	it("accepts an answer of exactly 500 characters", () => {
		const { errors } = oneRow({ answer: "x".repeat(500) });

		expect(errors).toEqual([]);
	});

	it("numbers rows as the spreadsheet shows them, header row included", () => {
		const { errors } = mapRows([
			{ question: "", type: "fillblank", answer: "x" },
			{ question: "ok", type: "fillblank", answer: "y" },
			{ question: "", type: "fillblank", answer: "z" },
		]);

		expect(errors.map((e) => e.row)).toEqual([2, 4]);
	});

	it("keeps a row number the workbook reported", () => {
		const { errors } = mapRows([
			{ question: "", type: "fillblank", answer: "x", __row: 7 },
		]);

		expect(errors[0]?.row).toBe(7);
	});

	it("skips a row where every cell is empty", () => {
		const { questions, errors } = mapRows([
			{
				question: "",
				type: "",
				answer: "",
				options: "",
				explanation: "",
				points: "",
			},
			{},
		]);

		expect(questions).toEqual([]);
		expect(errors).toEqual([]);
	});
});
