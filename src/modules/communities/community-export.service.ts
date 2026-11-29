import { and, count, eq, ne, sql } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { LessonStatus } from "@/enums";
import {
	throwBadRequestError,
	throwConflictError,
} from "@/helpers/errors/throw-errors";
import { lessons, modules } from "../courses/course.model";
import { enrollments, lessonProgress } from "../enrollments/enrollment.model";
import { users } from "../user/user.model";
import { communities, communityMembers } from "./community.model";

export const CommunityExportTypes = ["members", "completion"] as const;
export type CommunityExportType = (typeof CommunityExportTypes)[number];

export const CommunityExportMessages = {
	BAD_TYPE: "type must be members or completion",
	TOO_MANY_ROWS:
		"This community has more than 10,000 rows. Export it in smaller batches by status.",
};

/** @info - A cell starting with these is a formula to Excel and Sheets. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * @info - Two rules, both learned the hard way with exports:
 * 1. Quote a cell holding a comma, a quote or a newline, doubling inner quotes,
 *    or the reader sees the wrong number of columns.
 * 2. Prefix a leading `=`, `+`, `-` or `@` with an apostrophe so the spreadsheet
 *    shows text instead of running it.
 */
export const csvCell = (value: string | number | null | undefined) => {
	const text = value == null ? "" : String(value);
	const safe = FORMULA_START.test(text) ? `'${text}` : text;
	return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const csv = (header: string[], rows: (string | number | null)[][]) =>
	[header.join(","), ...rows.map((row) => row.map(csvCell).join(",")), ""].join(
		"\r\n",
	);

const MAX_ROWS = 10_000;

export class CommunityExportService {
	private static instance: CommunityExportService;

	static getInstance(): CommunityExportService {
		if (!this.instance) this.instance = new CommunityExportService();
		return this.instance;
	}

	/**
	 * @info - The route already passed `requireCommunityAdmin`, so the slug is
	 * trusted; the community row is still read for its id and to answer 404 on a
	 * row that vanished between the guard and here.
	 */
	private communityBySlug = async (slug: string) => {
		const rows = await getDb()
			.select({ id: communities.id, slug: communities.slug })
			.from(communities)
			.where(eq(communities.slug, slug))
			.limit(1);
		const row = rows[0] ?? throwBadRequestError("Community not found.");
		return row;
	};

	export = async (slug: string, type?: string) => {
		if (!CommunityExportTypes.includes(type as CommunityExportType)) {
			throwBadRequestError(CommunityExportMessages.BAD_TYPE);
		}
		const community = await this.communityBySlug(slug);
		const communityId = Number(community.id);

		const rows =
			type === "members"
				? await this.memberRows(communityId)
				: await this.completionRows(communityId);

		/* Checked on the built rows: nothing is written before this point, so a
		 * refusal leaves no partial file behind. */
		if (rows.length > MAX_ROWS) {
			throwConflictError(CommunityExportMessages.TOO_MANY_ROWS);
		}

		const header =
			type === "members"
				? ["name", "email", "role", "status", "joined_at"]
				: [
						"name",
						"email",
						"courses_enrolled",
						"lessons_completed",
						"completion_percent",
					];

		return {
			filename: `${slug}-${type}.csv`,
			csv: csv(header, rows),
		};
	};

	private memberRows = async (communityId: number) => {
		const rows = await getDb()
			.select({
				firstName: users.firstName,
				lastName: users.lastName,
				email: users.email,
				role: communityMembers.memberRole,
				status: communityMembers.status,
				joinedAt: communityMembers.joinedAt,
			})
			.from(communityMembers)
			.innerJoin(users, eq(users.id, communityMembers.userId))
			.where(eq(communityMembers.communityId, communityId))
			.orderBy(communityMembers.joinedAt);

		return rows.map((row) => [
			`${row.firstName} ${row.lastName}`.trim(),
			row.email,
			row.role,
			row.status,
			row.joinedAt ? new Date(row.joinedAt).toISOString() : "",
		]);
	};

	/**
	 * @info - Completion is computed, never read from `enrollments.progress_percent`:
	 * that column is only filled by the dev seed, so a real student would export as
	 * 0. The rule is the student dashboard's and the certificate's — completed
	 * lessons over published lessons.
	 */
	private completionRows = async (communityId: number) => {
		const db = getDb();

		const members = await db
			.select({
				userId: communityMembers.userId,
				firstName: users.firstName,
				lastName: users.lastName,
				email: users.email,
			})
			.from(communityMembers)
			.innerJoin(users, eq(users.id, communityMembers.userId))
			.where(eq(communityMembers.communityId, communityId))
			.orderBy(communityMembers.joinedAt);

		if (members.length === 0) return [];

		const userIds = members.map((member) => Number(member.userId));

		const enrolled = await db
			.select({
				userId: enrollments.userId,
				courseId: enrollments.courseId,
			})
			.from(enrollments)
			.where(sql`${enrollments.userId} IN ${userIds}`);

		const published = await db
			.select({ courseId: modules.courseId, total: count() })
			.from(lessons)
			.innerJoin(modules, eq(modules.id, lessons.moduleId))
			.where(ne(lessons.status, LessonStatus.DRAFT as any))
			.groupBy(modules.courseId);

		const done = await db
			.select({
				userId: enrollments.userId,
				courseId: enrollments.courseId,
				total: count(),
			})
			.from(lessonProgress)
			.innerJoin(enrollments, eq(enrollments.id, lessonProgress.enrollmentId))
			.where(
				and(
					eq(lessonProgress.completed, true),
					sql`${enrollments.userId} IN ${userIds}`,
				),
			)
			.groupBy(enrollments.userId, enrollments.courseId);

		const lessonsPerCourse = new Map(
			published.map((row) => [Number(row.courseId), Number(row.total)]),
		);
		const donePerCourse = new Map(
			done.map((row) => [
				`${Number(row.userId)}:${Number(row.courseId)}`,
				Number(row.total),
			]),
		);

		return members.map((member) => {
			const mine = enrolled.filter(
				(row) => Number(row.userId) === Number(member.userId),
			);
			let total = 0;
			let completed = 0;
			for (const row of mine) {
				const courseId = Number(row.courseId);
				total += lessonsPerCourse.get(courseId) ?? 0;
				completed +=
					donePerCourse.get(`${Number(member.userId)}:${courseId}`) ?? 0;
			}
			const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
			return [
				`${member.firstName} ${member.lastName}`.trim(),
				member.email,
				mine.length,
				completed,
				percent,
			];
		});
	};
}
