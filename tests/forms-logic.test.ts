import { describe, expect, it } from "vitest";
import { validateAnswers } from "@/modules/forms/forms.answers";
import { reconcileDefinition } from "@/modules/forms/forms.definition";
import {
	type FormDefinition,
	type FormField,
	sameShape,
} from "@/modules/forms/forms.types";

const id = (n: number) => `a${String(n).padStart(11, "0")}`;
const field = (n: number, extra: Partial<FormField> = {}): FormField => ({
	id: id(n),
	type: "short_text",
	label: `Q${n}`,
	required: false,
	addedAtVersion: 99,
	...extra,
});
const def = (...fields: FormField[]): FormDefinition => ({
	sections: [{ id: id(900), title: "S", fields }],
});

/* @info - D6 (revised): the fourth argument is the set of field ids that have answers. */
const answered = (...n: number[]) => new Set(n.map(id));
const none = new Set<string>();

describe("reconcileDefinition", () => {
	it("stamps a new field with the new version and ignores client-sent stamps", () => {
		const out = reconcileDefinition(
			null,
			def(field(1, { addedAtVersion: 1, requiredSinceVersion: 1 })),
			4,
			none,
		);
		expect(out.sections[0]!.fields[0]!.addedAtVersion).toBe(4);
	});

	it("keeps an existing field's stamps and stamps required only when it becomes required", () => {
		const v1 = reconcileDefinition(null, def(field(1)), 1, none);
		const v2 = reconcileDefinition(
			v1,
			def(field(1, { required: true })),
			2,
			none,
		);
		expect(v2.sections[0]!.fields[0]!.addedAtVersion).toBe(1);
		expect(v2.sections[0]!.fields[0]!.requiredSinceVersion).toBe(2);
		const v3 = reconcileDefinition(
			v2,
			def(field(1, { required: true, label: "Renamed" })),
			3,
			none,
		);
		expect(v3.sections[0]!.fields[0]!.requiredSinceVersion).toBe(2);
		const v4 = reconcileDefinition(
			v3,
			def(field(1, { required: false })),
			4,
			none,
		);
		expect(v4.sections[0]!.fields[0]!.requiredSinceVersion).toBeUndefined();
	});

	it("archives a removed field and refuses to let its id come back", () => {
		const v1 = reconcileDefinition(null, def(field(1), field(2)), 1, none);
		const v2 = reconcileDefinition(v1, def(field(2)), 2, none);
		expect(v2.archivedFields?.map((f) => f.id)).toEqual([id(1)]);
		expect(() =>
			reconcileDefinition(v2, def(field(1), field(2)), 3, none),
		).toThrow();
	});

	const opts = [
		{ id: id(100), label: "A" },
		{ id: id(101), label: "B" },
	];

	it("applies a same-shape type change in place even when the field has answers", () => {
		const v1 = reconcileDefinition(
			null,
			def(field(1, { type: "multiple_choice", options: opts })),
			1,
			none,
		);
		const v2 = reconcileDefinition(
			v1,
			def(field(1, { type: "dropdown", options: opts })),
			2,
			answered(1),
		);
		expect(v2.sections[0]!.fields[0]!.type).toBe("dropdown");
		expect(v2.sections[0]!.fields[0]!.options?.map((o) => o.id)).toEqual([
			id(100),
			id(101),
		]);
		for (const [from, to] of [
			["short_text", "long_text"],
			["long_text", "short_text"],
			["email", "short_text"],
			["phone", "long_text"],
		] as const) {
			const before = reconcileDefinition(
				null,
				def(field(1, { type: from })),
				1,
				none,
			);
			expect(() =>
				reconcileDefinition(
					before,
					def(field(1, { type: to })),
					2,
					answered(1),
				),
			).not.toThrow();
		}
	});

	it("matches the spec's same-shape table for every pair of types", () => {
		const types = [
			"short_text",
			"long_text",
			"multiple_choice",
			"checkboxes",
			"dropdown",
			"linear_scale",
			"date",
			"email",
			"phone",
		] as const;
		const same = new Set([
			"multiple_choice>dropdown",
			"dropdown>multiple_choice",
			"short_text>long_text",
			"long_text>short_text",
			"email>short_text",
			"email>long_text",
			"phone>short_text",
			"phone>long_text",
		]);
		for (const a of types)
			for (const b of types)
				expect(sameShape(a, b), `${a} -> ${b}`).toBe(
					a === b || same.has(`${a}>${b}`),
				);
	});

	it("refuses a shape-changing type change only on a field that has answers", () => {
		const v1 = reconcileDefinition(null, def(field(1), field(2)), 1, none);
		const toScale = (n: number) =>
			field(n, { type: "linear_scale", scale: { min: 1, max: 5 } });
		expect(() =>
			reconcileDefinition(v1, def(toScale(1), field(2)), 2, answered(1)),
		).toThrow(/type/i);
		expect(() =>
			reconcileDefinition(v1, def(field(1), toScale(2)), 2, answered(1)),
		).not.toThrow();
		const short = reconcileDefinition(null, def(field(1)), 1, none);
		expect(() =>
			reconcileDefinition(
				short,
				def(field(1, { type: "email" })),
				2,
				answered(1),
			),
		).toThrow(/type/i);
	});

	it("refuses a scale range change only on a scale that has answers", () => {
		const v1 = reconcileDefinition(
			null,
			def(field(1, { type: "linear_scale", scale: { min: 1, max: 5 } })),
			1,
			none,
		);
		const wider = def(
			field(1, { type: "linear_scale", scale: { min: 1, max: 10 } }),
		);
		expect(() => reconcileDefinition(v1, wider, 2, answered(1))).toThrow(
			/scale|range/i,
		);
		expect(() => reconcileDefinition(v1, wider, 2, none)).not.toThrow();
	});

	it("archives a removed option with the version it was removed in", () => {
		const choice = (opts: string[]) =>
			field(1, {
				type: "multiple_choice",
				options: opts.map((o, i) => ({ id: id(100 + i), label: o })),
			});
		const v1 = reconcileDefinition(null, def(choice(["A", "B"])), 1, none);
		const v2 = reconcileDefinition(v1, def(choice(["A"])), 5, none);
		const opts = v2.sections[0]!.fields[0]!.options!;
		expect(opts.find((o) => o.id === id(101))).toMatchObject({
			archived: true,
			archivedAtVersion: 5,
		});
	});

	it("refuses bad ids and repeated ids", () => {
		expect(() =>
			reconcileDefinition(null, def(field(1, { id: "BAD" })), 1, none),
		).toThrow();
		expect(() =>
			reconcileDefinition(null, def(field(1), field(1)), 1, none),
		).toThrow();
	});
});

describe("validateAnswers", () => {
	const required = (n: number, since: number, added = 1): FormField =>
		field(n, {
			required: true,
			addedAtVersion: added,
			requiredSinceVersion: since,
		});

	it("requires a required field", () => {
		const r = validateAnswers(def(required(1, 1)), {}, 1, 1);
		expect(r.errors[id(1)]).toBeDefined();
	});

	it("excuses a field added after the respondent's version", () => {
		const r = validateAnswers(def(required(1, 3, 3)), {}, 2, 3);
		expect(r.errors).toEqual({});
	});

	it("excuses a field made required after the respondent's version", () => {
		const r = validateAnswers(def(required(1, 4, 1)), {}, 3, 4);
		expect(r.errors).toEqual({});
		expect(
			validateAnswers(def(required(1, 4, 1)), {}, 4, 4).errors[id(1)],
		).toBeDefined();
	});

	it("clamps the submitted version into 1..current", () => {
		const d = def(required(1, 3, 3));
		expect(validateAnswers(d, {}, 999, 3).errors[id(1)]).toBeDefined();
		expect(validateAnswers(d, {}, -5, 3).errors).toEqual({});
		expect(validateAnswers(d, {}, Number.NaN, 3).errors).toEqual({});
	});

	it("accepts an option archived after the respondent's version and refuses one archived before", () => {
		const f = field(1, {
			type: "multiple_choice",
			options: [
				{ id: id(100), label: "A" },
				{ id: id(101), label: "B", archived: true, archivedAtVersion: 5 },
			],
		});
		expect(
			validateAnswers(def(f), { [id(1)]: { id: id(101) } }, 4, 6).errors,
		).toEqual({});
		expect(
			validateAnswers(def(f), { [id(1)]: { id: id(101) } }, 5, 6).errors[id(1)],
		).toBeDefined();
	});

	it("checks each type's shape and limits", () => {
		const d = def(
			field(1, { type: "email" }),
			field(2, { type: "linear_scale", scale: { min: 1, max: 5 } }),
			field(3, { type: "date" }),
			field(4, {
				type: "checkboxes",
				allowOther: true,
				options: [{ id: id(100), label: "A" }],
			}),
			field(5, { type: "short_text" }),
		);
		const bad = validateAnswers(
			d,
			{
				[id(1)]: "nope",
				[id(2)]: 9,
				[id(3)]: "2026-02-31",
				[id(4)]: { ids: ["zzzzzzzzzzzz"] },
				[id(5)]: "x".repeat(501),
			},
			1,
			1,
		);
		expect(Object.keys(bad.errors).sort()).toEqual(
			[id(1), id(2), id(3), id(4), id(5)].sort(),
		);
		const good = validateAnswers(
			d,
			{
				[id(1)]: " a@example.com ",
				[id(2)]: 3,
				[id(3)]: "2026-02-28",
				[id(4)]: { ids: [id(100)], other: "Z" },
				[id(5)]: "<b>hi</b>",
			},
			1,
			1,
		);
		expect(good.errors).toEqual({});
		expect(good.answers[id(5)]).toBe("hi");
		expect(good.answers[id(1)]).toBe("a@example.com");
	});

	it("ignores unknown ids", () => {
		const r = validateAnswers(
			def(field(1)),
			{ [id(1)]: "ok", zzzzzzzzzzzz: "stray" },
			1,
			1,
		);
		expect(Object.keys(r.answers)).toEqual([id(1)]);
	});
});

describe("answer limits count characters", () => {
	it("accepts 500 emoji in a 500 character short answer and refuses 501", () => {
		const d = reconcileDefinition(null, def(field(1)), 1, none);
		const ok = validateAnswers(d, { [id(1)]: "\u{1F600}".repeat(500) }, 1, 1);
		expect(ok.errors).toEqual({});
		const tooLong = validateAnswers(
			d,
			{ [id(1)]: "\u{1F600}".repeat(501) },
			1,
			1,
		);
		expect(tooLong.errors[id(1)]).toBeTruthy();
	});
});
