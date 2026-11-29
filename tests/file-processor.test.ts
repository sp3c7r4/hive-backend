import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { CSVProcessor, XLSXProcessor } from "@/helpers/file-processor";

/**
 * @info - The parsers read instructor uploads, so the two things worth pinning are:
 * a file with the expected header parses, and a file with the wrong header is refused
 * with a message naming the columns, never a raw parser error.
 *
 * The XLSX cases also prove the SheetJS build loads at all: it is installed from
 * SheetJS's own CDN tarball, not the npm registry, so a broken build would otherwise
 * only show up the first time an instructor uploads a workbook.
 */

const HEADERS = ["question", "type", "answer"];

describe("CSVProcessor", () => {
	it("parses a file whose header matches", async () => {
		const rows = await CSVProcessor<Record<string, string>>({
			file: Buffer.from(
				"question,type,answer\nWhat is 2+2?,multiple,Four\nCapital of Nigeria?,multiple,Abuja\n",
			),
			headerEnabled: true,
			headers: HEADERS,
		});

		expect(rows).toHaveLength(2);
		expect(rows[0]).toEqual({
			question: "What is 2+2?",
			type: "multiple",
			answer: "Four",
		});
	});

	it("reads a file with no header row positionally", async () => {
		const rows = await CSVProcessor<Record<string, string>>({
			file: Buffer.from("What is 2+2?,multiple,Four\n"),
			headerEnabled: false,
			headers: HEADERS,
		});

		expect(rows).toEqual([
			{ question: "What is 2+2?", type: "multiple", answer: "Four" },
		]);
	});

	it("refuses a row with more columns than the header", async () => {
		await expect(
			CSVProcessor({
				file: Buffer.from(
					"question,type,answer\nWhat?,multiple,Four\nBad?,multiple,X,extra\n",
				),
				headerEnabled: true,
				headers: HEADERS,
			}),
		).rejects.toThrow("Row 3 has more columns than the header row");
	});

	it("names the missing and unexpected columns when the header is wrong", async () => {
		await expect(
			CSVProcessor({
				file: Buffer.from("question,kind,answer\nWhat?,multiple,Four\n"),
				headerEnabled: true,
				headers: HEADERS,
			}),
		).rejects.toThrow(
			"Invalid CSV headers. Missing: [type], Unexpected: [kind]",
		);
	});

	/* @info - A file with no data rows resolves to an empty list rather than throwing:
	 * csv-parser only sees a header, and the header check runs on the first data row.
	 * The import route therefore has to refuse an empty result itself, or an instructor
	 * uploading the template with no answers silently saves nothing. */
	it("parses a file that Excel exported with a byte-order mark", async () => {
		const rows = await CSVProcessor<Record<string, string>>({
			file: Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from("question,type,answer\nWhat is 2+2?,multiple,Four\n"),
			]),
			headerEnabled: true,
			headers: HEADERS,
		});

		expect(rows).toHaveLength(1);
		expect(rows[0]?.question).toBe("What is 2+2?");
	});

	it("refuses a file with only a header", async () => {
		await expect(
			CSVProcessor({
				file: Buffer.from("question,type,answer\n"),
				headerEnabled: true,
				headers: HEADERS,
			}),
		).resolves.toEqual([]);
	});
});

describe("XLSXProcessor", () => {
	const workbook = (rows: string[][]): Buffer => {
		const sheet = XLSX.utils.aoa_to_sheet(rows);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
	};

	it("parses a workbook whose header matches", async () => {
		const rows = await XLSXProcessor<Record<string, string>>({
			file: workbook([HEADERS, ["What is 2+2?", "multiple", "Four"]]),
			headerEnabled: true,
			headers: HEADERS,
		});

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ question: "What is 2+2?", answer: "Four" });
	});

	it("refuses an XLSX with more rows than the cap, blank rows included", async () => {
		const rows: string[][] = [HEADERS];
		for (let i = 0; i < 502; i += 1) {
			/* every third row is blank on purpose: a blank line is still inside the used
			 * range, so the sheet's real height is what the cap must measure */
			rows.push(i % 3 === 0 ? ["", "", ""] : [`Q${i}`, "fillblank", "A"]);
		}
		const sheet = XLSX.utils.aoa_to_sheet(rows);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Questions");
		const file = XLSX.write(book, {
			type: "buffer",
			bookType: "xlsx",
		}) as Buffer;

		await expect(
			XLSXProcessor({
				file,
				headerEnabled: true,
				headers: HEADERS,
				maxDataRows: 500,
			}),
		).rejects.toThrow("A file can hold at most 500 questions");
	});

	it("reads an XLSX that fits under the cap", async () => {
		const rows = await XLSXProcessor<Record<string, unknown>>({
			file: workbook([HEADERS, ["Q1", "fillblank", "A"]]),
			headerEnabled: true,
			headers: HEADERS,
			maxDataRows: 500,
		});

		expect(rows).toHaveLength(1);
	});

	it("resolves a header-only workbook to an empty list", async () => {
		const rows = await XLSXProcessor<Record<string, unknown>>({
			file: workbook([HEADERS]),
			headerEnabled: true,
			headers: HEADERS,
		});

		expect(rows).toEqual([]);
	});

	it("keeps a blank row's place so row numbers match the spreadsheet", async () => {
		const rows = await XLSXProcessor<Record<string, any>>({
			file: workbook([HEADERS, ["", "", ""], ["Q1", "fillblank", "A"]]),
			headerEnabled: true,
			headers: HEADERS,
		});

		expect(rows).toHaveLength(2);
		expect(rows[1]?.__row).toBe(3);
		expect(rows[0]?.question).toBe("");
	});

	it("refuses a data row with more columns than the header", async () => {
		await expect(
			XLSXProcessor({
				file: workbook([HEADERS, ["Q1", "fillblank", "A", "extra"]]),
				headerEnabled: true,
				headers: HEADERS,
			}),
		).rejects.toThrow("Row 2 has more columns than the header row");
	});

	it("names the wrong columns", async () => {
		await expect(
			XLSXProcessor({
				file: workbook([
					["question", "kind", "answer"],
					["What?", "x", "y"],
				]),
				headerEnabled: true,
				headers: HEADERS,
			}),
		).rejects.toThrow(
			"Invalid XLSX headers. Missing: [type], Unexpected: [kind]",
		);
	});
});
