import { describe, expect, it } from "vitest";
import { validateAnswers } from "@/modules/forms/forms.answers";
import { reconcileDefinition } from "@/modules/forms/forms.definition";
import {
	contentDispositionFor,
	fileKey,
	finalKeyOf,
	kindsAllow,
	newPublicId,
	sanitizeName,
	sniffMime,
	stagingKeyOf,
} from "@/modules/forms/forms.files";
import type { FormDefinition, FormField } from "@/modules/forms/forms.types";

const id = (n: number) => `a${String(n).padStart(11, "0")}`;
const fileField = (n: number, extra: Partial<FormField> = {}): FormField => ({
	id: id(n),
	type: "file_upload",
	label: `F${n}`,
	required: false,
	addedAtVersion: 1,
	files: { kinds: ["pdf"], max: 2 },
	...extra,
});
const def = (...fields: FormField[]): FormDefinition => ({
	sections: [{ id: id(900), title: "S", fields }],
});
const none = new Set<string>();

const bytes = (...b: number[]) => Uint8Array.from(b);
const ascii = (s: string) =>
	Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

describe("sniffMime (AC8, AC9)", () => {
	it("recognises the four real headers", () => {
		expect(sniffMime(ascii("%PDF-1.7\n"))).toBe("application/pdf");
		expect(sniffMime(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0))).toBe("image/jpeg");
		expect(
			sniffMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)),
		).toBe("image/png");
		expect(
			sniffMime(
				Uint8Array.from([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WEBPVP8 ")]),
			),
		).toBe("image/webp");
	});
	it("refuses text, a GIF, a ZIP, an empty buffer and a RIFF that is not WebP", () => {
		expect(sniffMime(ascii("hello world, not a pdf"))).toBeNull();
		expect(sniffMime(ascii("GIF89a......"))).toBeNull();
		expect(sniffMime(bytes(0x50, 0x4b, 0x03, 0x04))).toBeNull();
		expect(sniffMime(bytes())).toBeNull();
		expect(
			sniffMime(
				Uint8Array.from([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WAVEfmt ")]),
			),
		).toBeNull();
	});
});

describe("sanitizeName (AC19)", () => {
	it("strips paths, quotes, separators and control characters", () => {
		const out = sanitizeName('../../a"b;c.pdf', "application/pdf");
		expect(out).not.toMatch(/[\\/"<>|:*?]/);
		expect([...out].every((c) => c.charCodeAt(0) > 31)).toBe(true);
		expect(out.endsWith(".pdf")).toBe(true);
	});
	it("caps at 120 characters and keeps the verified extension", () => {
		const out = sanitizeName(`${"x".repeat(300)}.pdf`, "application/pdf");
		expect(out.length).toBeLessThanOrEqual(120);
		expect(out.endsWith(".pdf")).toBe(true);
	});
	it("forces the extension of the verified type, not the claimed one", () => {
		expect(sanitizeName("evil.exe", "image/png")).toBe("evil.png");
		expect(sanitizeName("photo.jpeg", "image/jpeg")).toBe("photo.jpg");
	});
	it("falls back when nothing usable is left", () => {
		expect(sanitizeName("...", "image/webp")).toBe("file.webp");
		expect(sanitizeName("\u0000\u0001", "application/pdf")).toBe("file.pdf");
	});
});

describe("contentDispositionFor", () => {
	it("is an attachment with an ASCII fallback and a percent-encoded UTF-8 name", () => {
		const h = contentDispositionFor("Résumé final.pdf");
		expect(h.startsWith("attachment;")).toBe(true);
		expect(h).toContain("filename*=UTF-8''R%C3%A9sum%C3%A9%20final.pdf");
		expect(h).toMatch(/filename="[\x20-\x7e]*"/);
	});
});

describe("kindsAllow, keys and ids", () => {
	it("maps kinds to mimes", () => {
		expect(kindsAllow(["pdf"], "application/pdf")).toBe(true);
		expect(kindsAllow(["pdf"], "image/png")).toBe(false);
		expect(kindsAllow(["image"], "image/webp")).toBe(true);
		expect(kindsAllow(["image"], "image/gif")).toBe(false);
		expect(kindsAllow(["pdf", "image"], "application/msword")).toBe(false);
	});
	it("builds an environment-scoped key with the verified extension", () => {
		const pid = newPublicId();
		expect(pid).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(fileKey("staging", 7, pid, "image/jpeg")).toBe(
			`staging/form-files/7/${pid}.jpg`,
		);
	});
});

describe("file_upload definition (AC24)", () => {
	const ok = (f: FormField) => reconcileDefinition(null, def(f), 1, none);
	it("keeps a valid files config", () => {
		const out = ok(fileField(1));
		expect(out.sections[0]!.fields[0]!.files).toEqual({
			kinds: ["pdf"],
			max: 2,
		});
	});
	it("refuses empty or duplicate kinds, a bad max and a missing config", () => {
		expect(() => ok(fileField(1, { files: { kinds: [], max: 1 } }))).toThrow();
		expect(() =>
			ok(fileField(1, { files: { kinds: ["pdf", "pdf"], max: 1 } })),
		).toThrow();
		expect(() =>
			ok(fileField(1, { files: { kinds: ["pdf"], max: 0 } })),
		).toThrow();
		expect(() =>
			ok(fileField(1, { files: { kinds: ["pdf"], max: 6 } })),
		).toThrow();
		expect(() => ok(fileField(1, { files: undefined }))).toThrow();
	});
	it("drops files config from any other type", () => {
		const out = ok(
			fileField(1, { type: "short_text", files: { kinds: ["pdf"], max: 1 } }),
		);
		expect(out.sections[0]!.fields[0]!.files).toBeUndefined();
	});
	it("changing kinds or max on an answered question is allowed (AC23)", () => {
		const before = ok(fileField(1));
		const after = reconcileDefinition(
			before,
			def(fileField(1, { files: { kinds: ["image"], max: 5 } })),
			2,
			new Set([id(1)]),
		);
		expect(after.sections[0]!.fields[0]!.files).toEqual({
			kinds: ["image"],
			max: 5,
		});
	});
	it("changing the type of an answered file question is a 409 (AC23)", () => {
		const before = ok(fileField(1));
		expect(() =>
			reconcileDefinition(
				before,
				def(fileField(1, { type: "short_text" })),
				2,
				new Set([id(1)]),
			),
		).toThrow();
	});
});

describe("file_upload answer shape (AC14 shape half)", () => {
	const d = def(
		fileField(1, { required: true, files: { kinds: ["pdf"], max: 2 } }),
	);
	const run = (v: unknown) => validateAnswers(d, { [id(1)]: v }, 1, 1);
	const pid = (c: string) => c.repeat(22);

	it("accepts one or max ids and keeps only the ids", () => {
		expect(run({ files: [{ id: pid("a") }] }).answers[id(1)]).toEqual({
			files: [{ id: pid("a") }],
		});
		expect(run({ files: [{ id: pid("a") }, { id: pid("b") }] }).errors).toEqual(
			{},
		);
	});
	it("an empty list counts as unanswered, so required fails", () => {
		expect(run({ files: [] }).errors[id(1)]).toBeDefined();
		expect(validateAnswers(d, {}, 1, 1).errors[id(1)]).toBeDefined();
	});
	it("refuses more than max, repeated ids, bad ids and a wrong shape", () => {
		expect(
			run({
				files: [pid("a"), pid("b")]
					.map((x) => ({ id: x }))
					.concat([{ id: pid("c") }]),
			}).errors[id(1)],
		).toBeDefined();
		expect(
			run({ files: [{ id: pid("a") }, { id: pid("a") }] }).errors[id(1)],
		).toBeDefined();
		expect(run({ files: [{ id: "short" }] }).errors[id(1)]).toBeDefined();
		expect(run({ files: "nope" }).errors[id(1)]).toBeDefined();
		expect(run("nope").errors[id(1)]).toBeDefined();
	});
});

describe("final and staging keys (review F1)", () => {
	it("finalKeyOf puts the file under ready/ and stagingKeyOf undoes it", () => {
		const staging = "prod/form-files/7/AbC_dEf-123456789012.pdf";
		const final = finalKeyOf(staging);
		expect(final).toBe("prod/form-files/7/ready/AbC_dEf-123456789012.pdf");
		expect(stagingKeyOf(final)).toBe(staging);
		expect(stagingKeyOf(staging)).toBe(staging);
		expect(finalKeyOf(final)).toBe(final);
	});
});

describe("sanitizeName strips format characters (review F9)", () => {
	it("removes bidi overrides, zero-width characters and line separators", () => {
		const out = sanitizeName(
			"inv\u202Eoice\u200B\u2028.pdf",
			"application/pdf",
		);
		expect(out).toBe("invoice.pdf");
	});
});
