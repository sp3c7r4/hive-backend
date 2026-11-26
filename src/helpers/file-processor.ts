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
			csv(options.headerEnabled === false ? { headers: options.headers } : {}),
		);

		stream.on("data", (row: Record<string, any>) => {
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
		 * one signal that the workbook held more rows than were read. */
		if (options.maxDataRows && (sheet as { "!fullref"?: string })["!fullref"]) {
			return throwBadRequestError(
				`The file has more than ${options.maxDataRows} question rows`,
			);
		}

		/**
		 * @info - headerEnabled: false means the file has no header row of its
		 * own, so `options.headers` are imposed positionally as the column keys.
		 * Otherwise, sheet_to_json reads the file's real first row as headers,
		 * which we validate below.
		 */
		const records = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, {
			defval: null, // keep every key present even on sparsely-filled rows
			...(options.headerEnabled === false ? { header: options.headers } : {}),
		});

		if (options.headerEnabled) {
			const first = records[0];
			const actualHeaders = first ? Object.keys(first) : [];
			const missing = _.difference(options.headers, actualHeaders);
			const unexpected = _.difference(actualHeaders, options.headers);

			if (missing.length > 0 || unexpected.length > 0) {
				return throwBadRequestError(
					`Invalid XLSX headers. Missing: [${missing.join(", ")}], Unexpected: [${unexpected.join(", ")}]`,
				);
			}
		}

		log.info("XLSX data processed successfully.");
		return records as T[];
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.error("Failed to process XLSX", message);
		return throwBadRequestError(message);
	}
}
