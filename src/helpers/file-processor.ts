/**
 * CSV / XLSX file processors.
 *
 * @info - Both read an untrusted instructor upload, so every failure is a 400 with a
 * message the instructor can act on, never a raw parser error.
 */

import { Readable } from "node:stream";
import csv from "csv-parser";
import _ from "lodash";
import * as XLSX from "xlsx";
import { serviceLogger } from "@/utils";
import { throwBadRequestError } from "./errors";

const log = serviceLogger("File Processor");

interface ProcessorOptions {
	file: Buffer;
}

type CSVProcessorOptions = ProcessorOptions &
	(
		| { headerEnabled: boolean; headers: string[] }
		| { headers?: never; headerEnabled?: never }
	);

type XLSXProcessorOptions = ProcessorOptions &
	(
		| { headerEnabled: boolean; headers: string[] }
		| { headers?: never; headerEnabled?: never }
	) & {
		/** @info - An XLSX is not streamed, so the row cap has to be applied by the
		 * reader. Passed to SheetJS as `sheetRows`, then verified through `!fullref`. */
		maxDataRows?: number;
	};

/**
 * @info - Excel's "CSV UTF-8" export starts with a byte-order mark. Left in place, the
 * first header cell reads as "\uFEFFquestion" and every header check fails with a
 * message that looks like the instructor's fault.
 */
const stripBom = (buffer: Buffer): Buffer =>
	buffer.length >= 3 &&
	buffer[0] === 0xef &&
	buffer[1] === 0xbb &&
	buffer[2] === 0xbf
		? buffer.subarray(3)
		: buffer;

export function CSVProcessor<T extends Record<string, any>>(
	options: CSVProcessorOptions,
): Promise<T[]> {
	return new Promise((res, rej) => {
		const records: T[] = [];
		let headerChecked = false;

		/**
		 * @info - Only pass explicit headers to csv-parser when the file has
		 * NO header row of its own (headerEnabled: false, positional mapping).
		 * When headerEnabled is true, let csv-parser read the file's real
		 * header line as usual so we can validate it against `options.headers`.
		 */
		const stream = Readable.from(stripBom(options.file)).pipe(
			csv({
				/* @info - Without this, a row with more cells than the header silently drops
				 * the extras under `_N` keys, so `install,,,,5` can import with the wrong
				 * points. With it, the mismatch arrives as an error naming the row. */
				strict: true,
				...(options.headerEnabled === false
					? { headers: options.headers }
					: {}),
			}),
		);

		/** @info - Rows emitted so far, so a strict error can name the row it
		 * happened on: header line 1, then one line per emitted row. */
		let emitted = 0;

		stream.on("data", (row: Record<string, any>) => {
			emitted += 1;
			if (options.headerEnabled && !headerChecked) {
				headerChecked = true;

				const actualHeaders = Object.keys(row);
				const missing = _.difference(options.headers, actualHeaders);
				const unexpected = _.difference(actualHeaders, options.headers);

				if (missing.length > 0 || unexpected.length > 0) {
					stream.destroy();
					try {
						throwBadRequestError(
							`Invalid CSV headers. Missing: [${missing.join(", ")}], Unexpected: [${unexpected.join(", ")}]`,
						);
					} catch (error) {
						return rej(error);
					}
					return;
				}
			}

			records.push(row as T);
		});

		stream.on("error", (error) => {
			log.error("Failed to process CSV", error);
			try {
				if (
					(error as Error).message.includes(
						"Row length does not match headers",
					)
				) {
					throwBadRequestError(
						`Row ${emitted + 2} has more columns than the header row`,
					);
				}
				throwBadRequestError("Invalid or corrupted CSV file.");
			} catch (e) {
				return rej(e);
			}
		});

		stream.on("end", () => {
			log.info("CSV data processed successfully.");
			return res(records);
		});
	});
}

export async function XLSXProcessor<T extends Record<string, any>>(
	options: XLSXProcessorOptions,
): Promise<T[]> {
	try {
		const workbook = XLSX.read(options.file, {
			type: "buffer",
			cellDates: true,
			/* @info - Header row plus the allowed data rows plus one sentinel, so a sheet
			 * with exactly the cap is read whole and one row over is detectable. */
			...(options.maxDataRows ? { sheetRows: options.maxDataRows + 2 } : {}),
		});

		const sheetName = workbook.SheetNames[0];
		if (!sheetName) return throwBadRequestError("Uploaded file has no sheets.");
		const sheet = workbook.Sheets[sheetName];
		if (!sheet) return throwBadRequestError("Uploaded file has no sheets.");

		/* @info - SheetJS sets `!fullref` only when it truncated the sheet, which is the
		 * one signal that the workbook held more rows than were read. The wording is the
		 * service's own, so a 502-row workbook and a 501-row CSV say the same thing. */
		if (options.maxDataRows && (sheet as { "!fullref"?: string })["!fullref"]) {
			return throwBadRequestError(
				`A file can hold at most ${options.maxDataRows} questions`,
			);
		}

		if (options.headerEnabled) {
			/* @info - Read as positional arrays with blank rows kept: a blank row still
			 * occupies a row number in the spreadsheet, and an error must name the row
			 * the instructor sees, not the row after blanks were squeezed out. */
			const raw = XLSX.utils.sheet_to_json<any[]>(sheet, {
				header: 1,
				defval: "",
				blankrows: true,
			});
			const rangeStart = XLSX.utils.decode_range(sheet["!ref"] ?? "A1").s.r;
			const headerRow = raw[0] ?? [];
			/* @info - When a data row is wider than the header row, sheet_to_json pads
			 * every row (the header included) to the range width, so the padding must be
			 * trimmed before the comparison, or a real header looks wrong. */
			const actualHeaders = headerRow.map((cell) =>
				String(cell ?? "").trim(),
			);
			while (
				actualHeaders.length > 0 &&
				actualHeaders[actualHeaders.length - 1] === ""
			) {
				actualHeaders.pop();
			}
			const missing = _.difference(options.headers, actualHeaders);
			const unexpected = _.difference(actualHeaders, options.headers);

			if (missing.length > 0 || unexpected.length > 0) {
				return throwBadRequestError(
					`Invalid XLSX headers. Missing: [${missing.join(", ")}], Unexpected: [${unexpected.join(", ")}]`,
				);
			}

			const records: (Record<string, any> & { __row: number })[] = [];
			for (let i = 1; i < raw.length; i += 1) {
				const values = raw[i] ?? [];
				/* @info - The same padding means an extra column is the first cell past
				 * the real header width being non-empty; a padded row is empty there. */
				const beyond =
					values.length > options.headers.length
						? String(values[options.headers.length] ?? "").trim()
						: "";
				if (beyond !== "") {
					return throwBadRequestError(
						`Row ${rangeStart + 1 + i} has more columns than the header row`,
					);
				}
			const record = { __row: rangeStart + 1 + i } as Record<
				string,
				any
			> & { __row: number };
				options.headers.forEach((header, column) => {
					record[header] = values[column] ?? "";
				});
				records.push(record);
			}

			log.info("XLSX data processed successfully.");
			return records as T[];
		}

		/**
		 * @info - headerEnabled: false means the file has no header row of its
		 * own, so `options.headers` are imposed positionally as the column keys.
		 */
		const records = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, {
			defval: null, // keep every key present even on sparsely-filled rows
			header: options.headers,
		});

		log.info("XLSX data processed successfully.");
		return records as T[];
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.error("Failed to process XLSX", message);
		return throwBadRequestError(message);
	}
}
