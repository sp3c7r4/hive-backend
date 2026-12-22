import { describe, expect, it } from "vitest";
import { leaderboardToCsv } from "@/modules/assessments/leaderboard-csv";

const emails = new Map([
	[1, "ada@example.com"],
	[2, "=cmd@example.com"],
	[3, "c@example.com"],
]);

describe("leaderboardToCsv", () => {
	it("ranked first in order, then unranked with a reason", () => {
		const csv = leaderboardToCsv(
			{
				rows: [
					{
						rank: 1,
						userId: 1,
						name: "Ada L.",
						averagePercent: 90,
						completed: 2,
						total: 2,
						totalTimeSeconds: 600,
					},
				],
				unranked: [
					{
						userId: 3,
						name: "Cy D.",
						completed: 1,
						total: 2,
						averagePercent: 40,
						reason: "partial",
					},
					{
						userId: 4,
						name: "Eve F.",
						completed: 0,
						total: 2,
						averagePercent: null,
						reason: "not_started",
					},
				],
			},
			emails,
		).split("\r\n");
		expect(csv[0]).toBe(
			"Status,Rank,Name,Email,Average %,Assessments done,Assessments total,Total time (seconds),Reason",
		);
		expect(csv[1]).toBe("Ranked,1,Ada L.,ada@example.com,90,2,2,600,");
		expect(csv[2]).toBe("Unranked,,Cy D.,c@example.com,40,1,2,,Partly done");
		expect(csv[3]).toBe("Unranked,,Eve F.,,,0,2,,Not started");
	});

	it("guards formulas and quotes commas", () => {
		const csv = leaderboardToCsv(
			{
				rows: [
					{
						rank: 1,
						userId: 2,
						name: "=SUM(1), x",
						averagePercent: 0,
						completed: 1,
						total: 1,
						totalTimeSeconds: 5,
					},
				],
				unranked: [],
			},
			emails,
		);
		expect(csv).toContain(`Ranked,1,"'=SUM(1), x",'=cmd@example.com,0,1,1,5,`);
	});

	it("an empty board is only the header", () => {
		expect(
			leaderboardToCsv({ rows: [], unranked: [] }, emails).split("\r\n"),
		).toHaveLength(2);
	});
});
