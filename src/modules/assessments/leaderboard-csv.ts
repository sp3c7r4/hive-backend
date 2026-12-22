import { toCsv } from "@/helpers/csv.helper";
import type { LeaderboardRow, LeaderboardUnranked } from "./leaderboard";

export const LEADERBOARD_CSV_HEADER = [
	"Status",
	"Rank",
	"Name",
	"Email",
	"Average %",
	"Assessments done",
	"Assessments total",
	"Total time (seconds)",
	"Reason",
];

const REASON = { partial: "Partly done", not_started: "Not started" } as const;

/**
 * @info - Pure: the same ranked and unranked lists the screen shows, as CSV.
 * Unranked students have no rank and no time; their average may be blank
 * (never 0, which is a real score).
 */
export const leaderboardToCsv = (
	board: { rows: LeaderboardRow[]; unranked: LeaderboardUnranked[] },
	emails: Map<number, string>,
) =>
	toCsv(LEADERBOARD_CSV_HEADER, [
		...board.rows.map((r) => [
			"Ranked",
			r.rank,
			r.name,
			emails.get(r.userId) ?? "",
			r.averagePercent,
			r.completed,
			r.total,
			r.totalTimeSeconds,
			"",
		]),
		...board.unranked.map((u) => [
			"Unranked",
			"",
			u.name,
			emails.get(u.userId) ?? "",
			u.averagePercent,
			u.completed,
			u.total,
			"",
			REASON[u.reason],
		]),
	]);
