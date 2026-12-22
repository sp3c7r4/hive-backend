import { describe, expect, it } from "vitest";
import { exportFileName } from "@/helpers/csv.helper";

/* @info - Shared with the frontend: keep scripts/check-forms.mjs on the same list. */
const FIXTURES: [string, string][] = [
	["Class registration", "Class-registration-responses.csv"],
	[
		"NDE Capstone Submission: Cloud and AI Solutions",
		"NDE-Capstone-Submission-Cloud-and-AI-Solutions-responses.csv",
	],
	["  a__b - c  ", "a-b-c-responses.csv"],
	['a/b\\c:"d"?*<>|e', "abcde-responses.csv"],
	["Café Étude", "Café-Étude-responses.csv"],
	["???", "form-responses.csv"],
	["", "form-responses.csv"],
	["line\r\nbreak", "line-break-responses.csv"],
];

describe("exportFileName", () => {
	it.each(FIXTURES)("%j -> %s", (title, expected) => {
		expect(exportFileName(title, "responses")).toBe(expected);
	});

	it("cuts a long title to 80 characters", () => {
		const name = exportFileName("x".repeat(300), "responses");
		expect(name).toBe(`${"x".repeat(80)}-responses.csv`);
	});

	it("never leaves a hyphen dangling after the cut", () => {
		const name = exportFileName(`${"x".repeat(79)} tail`, "responses");
		expect(name).toBe(`${"x".repeat(79)}-responses.csv`);
	});
});
