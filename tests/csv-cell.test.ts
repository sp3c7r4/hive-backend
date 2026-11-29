import { describe, expect, it } from "vitest";
import { csvCell } from "@/modules/communities/community-export.service";

describe("csvCell formula guard", () => {
	it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tcmd", "\rcmd"])(
		"neutralises a leading formula character in %j",
		(value) => {
			expect(csvCell(value).replace(/^"/, "").startsWith("'")).toBe(true);
		},
	);

	it("leaves ordinary text alone and quotes commas", () => {
		expect(csvCell("Ada Obi")).toBe("Ada Obi");
		expect(csvCell("Obi, Ada")).toBe('"Obi, Ada"');
	});
});
