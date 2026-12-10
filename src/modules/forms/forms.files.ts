import { randomBytes } from "node:crypto";

/* @info - Pure helpers for the file upload question (spec 2026-12-10). No database, no S3. */

export const FILE_KINDS = ["pdf", "image"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const MIMES_BY_KIND: Record<FileKind, readonly string[]> = {
	pdf: ["application/pdf"],
	image: ["image/jpeg", "image/png", "image/webp"],
};

export const ALLOWED_MIMES = Object.values(MIMES_BY_KIND).flat() as [
	string,
	...string[],
];

const EXT: Record<string, string> = {
	"application/pdf": "pdf",
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};

export const extOf = (mime: string) => EXT[mime] ?? "bin";

export const kindsAllow = (kinds: readonly FileKind[], mime: string) =>
	kinds.some((k) => MIMES_BY_KIND[k].includes(mime));

/** @info - 16 random bytes, base64url: 22 characters, unguessable, safe in a URL and a column. */
export const newPublicId = () => randomBytes(16).toString("base64url");

/** @info - D7: per environment, per form; the extension is the verified type's, never the name's. */
export const fileKey = (
	env: string,
	formId: number,
	publicId: string,
	mime: string,
) => `${env}/form-files/${formId}/${publicId}.${extOf(mime)}`;

/**
 * @info - Review F1. The presigned PUT stays valid for minutes and can be reused, so the object a
 * respondent uploads (the "staging" key) can be overwritten after it was checked. Confirm copies
 * the verified bytes to a final key that no presigned URL covers, and only the final key is ever
 * linked. The staging key is derivable from it, so no extra column is needed.
 */
export const finalKeyOf = (key: string) =>
	key.includes("/ready/") ? key : key.replace(/\/([^/]+)$/, "/ready/$1");
export const stagingKeyOf = (key: string) => key.replace("/ready/", "/");

const startsWith = (b: Uint8Array, sig: number[], at = 0) =>
	b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);

/**
 * @info - D8: what the first bytes say the file is. S3 enforces the signed length, but a script
 * can PUT any bytes under a valid type header, so the declared type is only a claim.
 */
export const sniffMime = (b: Uint8Array): string | null => {
	if (startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
	if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
		return "image/png";
	if (
		startsWith(b, [0x52, 0x49, 0x46, 0x46]) &&
		startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)
	)
		return "image/webp";
	return null;
};

const NAME_MAX = 120;

/**
 * @info - The name a respondent gave, made safe to store, show and put in a header: no path, no
 * quotes or separators, no control characters, at most 120 characters, and the extension of the
 * verified type (a claimed `.exe` cannot survive).
 */
export const sanitizeName = (raw: string, mime: string) => {
	const ext = extOf(mime);
	const base = raw
		.replace(/^.*[\\/]/, "")
		/* @info - Control and format characters (bidi overrides, zero-width) are stripped too, so a
		 * name cannot show text that is not there. */
		.replace(/[\p{Cc}\p{Cf}\u2028\u2029"\\/:*?<>|;]/gu, "")
		.replace(/\s+/g, " ")
		.replace(/\.[A-Za-z0-9]{1,5}$/, "")
		.replace(/^[.\s]+|[.\s]+$/g, "")
		.trim();
	const stem = [...base]
		.slice(0, NAME_MAX - ext.length - 1)
		.join("")
		.trim();
	return `${stem || "file"}.${ext}`;
};

/** @info - D10: always an attachment, with an ASCII fallback and the real name percent-encoded. */
export const contentDispositionFor = (name: string) => {
	const ascii = name.replace(/[^\x20-\x7e]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};
