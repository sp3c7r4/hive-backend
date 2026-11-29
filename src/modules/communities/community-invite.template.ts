import * as XLSX from "xlsx";

/**
 * @info - The invite template and the invite import read the same single column, so a
 * downloaded template can never carry a header the import would then refuse. Emails only:
 * a name column would invite people by a display name nobody stores.
 */

export type InviteFileFormat = "csv" | "xlsx";

export const INVITE_COLUMN = "email";

/** @info - One fake row, so the shape is obvious. Not a real address, and never sent. */
const EXAMPLE_ROW = ["ada@example.com"];

export interface BuiltInviteTemplate {
	buffer: Buffer;
	contentType: string;
	filename: string;
}

export const buildInviteTemplate = (
	format: InviteFileFormat,
): BuiltInviteTemplate => {
	if (format === "xlsx") {
		const sheet = XLSX.utils.aoa_to_sheet([[INVITE_COLUMN], EXAMPLE_ROW]);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, sheet, "Invites");
		return {
			buffer: XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer,
			contentType:
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			filename: "hive-invite-template.xlsx",
		};
	}

	const csv = `${INVITE_COLUMN}\n${EXAMPLE_ROW[0]}\n`;
	return {
		buffer: Buffer.from(csv, "utf8"),
		contentType: "text/csv; charset=utf-8",
		filename: "hive-invite-template.csv",
	};
};

/** @info - Deliberately loose: the server's bulk endpoint is the authority on whether an
 * address is usable, and it answers per address. This only decides what to hand it, so a
 * strict pattern here would silently drop addresses that bulk would have refused by name. */
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const cellsOf = (buffer: Buffer, filename: string): string[] => {
	if (/\.(xlsx|xls)$/i.test(filename)) {
		const book = XLSX.read(buffer, { type: "buffer" });
		const sheet = book.Sheets[book.SheetNames[0] ?? ""];
		if (!sheet) return [];
		const rows = XLSX.utils.sheet_to_json<string[]>(sheet, {
			header: 1,
			raw: false,
		}) as string[][];
		return rows.flat().map((cell) => String(cell ?? ""));
	}
	/* @info - A plain text or csv file needs no parser: commas, semicolons, spaces and
	 * newlines are all separators people actually paste. */
	return buffer.toString("utf8").split(/[\s,;]+/);
};

export const emailsFromInviteFile = (
	buffer: Buffer,
	filename: string,
): { emails: string[]; ignored: number } => {
	const seen = new Set<string>();
	let ignored = 0;

	for (const cell of cellsOf(buffer, filename)) {
		const value = cell.trim();
		if (!value) continue;
		if (value.toLowerCase() === INVITE_COLUMN) continue;
		if (!LOOKS_LIKE_EMAIL.test(value)) {
			ignored += 1;
			continue;
		}
		seen.add(value.toLowerCase());
	}

	return { emails: [...seen], ignored };
};
