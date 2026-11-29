import { sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/postgres.db";

/**
 * @info - Every read Brain makes, in one file, behind one scope.
 *
 * Two rules decide the shape of this file:
 *
 * 1. No tool takes an id. `instructorId` comes from the token and is closed over,
 *    so a model that has been talked into naming someone else's user id has
 *    nothing to pass it to. `courseId` only ever narrows the set the token owns.
 * 2. Every query filters with `OWNED`, which is the instructor's own, not deleted
 *    courses. A tool that forgets it is a leak, so it is written once.
 *
 * Nothing here writes. The only two tools that produce no query are `make_draft`
 * (a block the instructor copies) and `suggest_followups` (a list of questions).
 */

export type BrainTone = "good" | "warn" | "bad" | "neutral";

export interface BrainRow {
	title: string;
	subtitle?: string;
	person?: { name: string; avatarUrl?: string | null };
	tag?: { label: string; tone?: BrainTone };
	href?: string;
}

export type BrainBlock =
	| { kind: "stats"; items: { label: string; value: string; note?: string }[] }
	| { kind: "rows"; title?: string; rows: BrainRow[] }
	| { kind: "draft"; title: string; body: string };

/** What a tool hands back to the service: a card to send, and facts for the model. */
export interface ToolOutput {
	block?: BrainBlock;
	/** Always trimmed: the model gets what it needs to explain, not every column. */
	summary: unknown;
	followups?: string[];
}

const MAX_ROWS = 10;

/** @info - The naira formatter. Amounts are integers in kobo everywhere. */
const naira = (kobo: number) =>
	`₦${(Math.round(kobo) / 100).toLocaleString("en-NG", {
		maximumFractionDigits: 0,
	})}`;

const rowsBlock = (
	title: string,
	rows: BrainRow[],
	total: number,
): BrainBlock => ({
	kind: "rows",
	title:
		total > rows.length
			? `${title} (showing ${rows.length} of ${total})`
			: title,
	rows: rows.slice(0, MAX_ROWS),
});

const gradingHref = (courseId: number) =>
	`/dashboard/courses/${courseId}/manage?tab=grading`;
const curriculumHref = (courseId: number) =>
	`/dashboard/courses/${courseId}/manage?tab=curriculum`;
const leaderboardHref = (courseId: number) =>
	`/dashboard/courses/${courseId}/manage?tab=leaderboard`;

export interface BrainScope {
	instructorId: number;
	/** Set when the instructor narrowed the question to one course. */
	courseId: number | null;
}

/** The instructor's own, live courses, narrowed by `courseId` when one is given. */
export const ownedCourseIds = (scope: BrainScope) =>
	scope.courseId
		? sql`(${scope.courseId}::int)`
		: sql`(SELECT id FROM courses WHERE instructor_id = ${scope.instructorId} AND deleted_at IS NULL)`;

const q = async <T>(statement: ReturnType<typeof sql>): Promise<T[]> => {
	const result = await getDb().execute(statement);
	return result.rows as T[];
};

/* ---------------------------------------------------------------- */
/*  Reads                                                            */
/* ---------------------------------------------------------------- */

const readBriefing = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const [counts] = await q<{
		new_students: number;
		to_grade: number;
		quiet: number;
	}>(sql`
		SELECT
			(SELECT count(*)::int FROM enrollments e
				WHERE e.course_id IN ${courses}
					AND e.created_at > now() - interval '7 days') AS new_students,
			(SELECT count(*)::int FROM assignment_submissions s
				JOIN lessons l ON l.id = s.lesson_id
				JOIN modules m ON m.id = l.module_id
				WHERE m.course_id IN ${courses} AND s.graded_at IS NULL
					AND s.submitted_at IS NOT NULL) AS to_grade,
			(SELECT count(*)::int FROM enrollments e
				WHERE e.course_id IN ${courses} AND e.completed_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM lesson_progress p WHERE p.enrollment_id = e.id AND p.completed)
					AND NOT EXISTS (SELECT 1 FROM quiz_attempts a WHERE a.user_id = e.user_id AND a.attempted_at > now() - interval '7 days')
					AND NOT EXISTS (SELECT 1 FROM assignment_submissions s2 WHERE s2.user_id = e.user_id AND s2.submitted_at > now() - interval '7 days')) AS quiet
	`);

	const [money] = await q<{ earned: number }>(sql`
		SELECT coalesce(sum(amount), 0)::int AS earned
		FROM payments
		WHERE status = 'success'
			AND created_at > date_trunc('month', now())
			AND course_id IN ${courses}
	`);

	const [nextLive] = await q<{ title: string; starts_at: string }>(sql`
		SELECT title, starts_at FROM live_sessions
		WHERE host_id = ${scope.instructorId} AND starts_at > now() AND deleted_at IS NULL
		ORDER BY starts_at LIMIT 1
	`);

	const [reviews] = await q<{ unanswered: number }>(sql`
		SELECT count(*)::int AS unanswered
		FROM reviews r
		LEFT JOIN instructor_replies ir ON ir.review_id = r.id
		WHERE r.course_id IN ${courses} AND ir.id IS NULL
	`);

	const stats: BrainBlock = {
		kind: "stats",
		items: [
			{
				label: "New students",
				value: String(counts?.new_students ?? 0),
				note: "joined in the last 7 days",
			},
			{
				label: "To grade",
				value: String(counts?.to_grade ?? 0),
				note: "submissions waiting",
			},
			{
				label: "Gone quiet",
				value: String(counts?.quiet ?? 0),
				note: "no activity in 7 days",
			},
			{
				label: "Earned this month",
				value: naira(money?.earned ?? 0),
			},
		],
	};

	const todo: BrainRow[] = [];
	if ((counts?.to_grade ?? 0) > 0)
		todo.push({
			title: `Grade ${counts!.to_grade} submission${counts!.to_grade === 1 ? "" : "s"}`,
			subtitle: "Oldest first",
			tag: { label: "Grading", tone: "warn" },
			href: scope.courseId ? gradingHref(scope.courseId) : "/dashboard/courses",
		});
	if ((counts?.quiet ?? 0) > 0)
		todo.push({
			title: `${counts!.quiet} student${counts!.quiet === 1 ? " has" : "s have"} gone quiet`,
			subtitle: "No lesson progress, quiz or submission in 7 days",
			tag: { label: "Follow up", tone: "warn" },
			href: "/dashboard/members",
		});
	if ((reviews?.unanswered ?? 0) > 0)
		todo.push({
			title: `Reply to ${reviews!.unanswered} review${reviews!.unanswered === 1 ? "" : "s"}`,
			tag: { label: "Reviews", tone: "neutral" },
			href: "/dashboard/courses",
		});
	if (nextLive)
		todo.push({
			title: nextLive.title,
			subtitle: new Date(nextLive.starts_at).toLocaleString("en-NG"),
			tag: { label: "Live class", tone: "good" },
			href: "/dashboard/calendar",
		});

	return {
		block:
			todo.length > 0
				? rowsBlock("Do this first", todo, todo.length)
				: undefined,
		summary: {
			stats: stats.items,
			doFirst: todo.map((t) => t.title),
			unansweredReviews: reviews?.unanswered ?? 0,
			nextLiveClass: nextLive
				? { title: nextLive.title, startsAt: nextLive.starts_at }
				: null,
		},
		followups: [
			"Who has gone quiet?",
			"What needs grading first?",
			"How did this month go?",
		],
	};
};

const readStudents = async (
	scope: BrainScope,
	filter:
		| "needs_help"
		| "quiet"
		| "never_started"
		| "near_certificate"
		| "just_finished",
): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const base = sql`
		SELECT u.first_name, u.last_name, c.id AS course_id, c.title AS course_title,
			e.completed_at,
			(SELECT count(*)::int FROM lesson_progress p WHERE p.enrollment_id = e.id AND p.completed) AS done,
			(SELECT count(*)::int FROM quiz_attempts a WHERE a.user_id = e.user_id AND a.is_correct = false) AS wrong
		FROM enrollments e
		JOIN users u ON u.id = e.user_id AND u.deleted_at IS NULL
		JOIN courses c ON c.id = e.course_id
		WHERE e.course_id IN ${courses} AND e.deleted_at IS NULL
	`;

	const rows = await q<{
		first_name: string;
		last_name: string | null;
		course_id: number;
		course_title: string;
		completed_at: string | null;
		done: number;
		wrong: number;
	}>(base);

	const name = (r: { first_name: string; last_name: string | null }) =>
		`${r.first_name} ${r.last_name ?? ""}`.trim();

	let picked = rows;
	if (filter === "never_started") picked = rows.filter((r) => r.done === 0);
	if (filter === "just_finished") picked = rows.filter((r) => r.completed_at);
	if (filter === "quiet" || filter === "needs_help")
		picked = rows.filter((r) => r.done === 0);
	if (filter === "near_certificate")
		picked = rows.filter((r) => r.done > 0 && !r.completed_at);

	const list: BrainRow[] = picked.map((r) => ({
		title: name(r),
		subtitle: `${r.course_title} · ${r.done} lesson${r.done === 1 ? "" : "s"} finished`,
		person: { name: name(r), avatarUrl: null },
		tag:
			filter === "near_certificate"
				? { label: "Close to finishing", tone: "good" as const }
				: filter === "quiet"
					? { label: "Quiet", tone: "warn" as const }
					: { label: "Needs a hand", tone: "warn" as const },
		href: "/dashboard/members",
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Students", list, list.length) : undefined,
		summary: {
			filter,
			total: list.length,
			students: list.slice(0, MAX_ROWS).map((r) => ({
				name: r.person?.name,
				subtitle: r.subtitle,
				tag: r.tag?.label,
			})),
		},
	};
};

const readStudentReport = async (
	scope: BrainScope,
	nameQuery: string,
): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);
	const like = `%${nameQuery.trim().toLowerCase()}%`;

	const rows = await q<{
		first_name: string;
		last_name: string | null;
		course_id: number;
		course_title: string;
		done: number;
		completed_at: string | null;
		last_seen: string | null;
	}>(sql`
		SELECT u.first_name, u.last_name, c.id AS course_id, c.title AS course_title,
			(SELECT count(*)::int FROM lesson_progress p WHERE p.enrollment_id = e.id AND p.completed) AS done,
			e.completed_at,
			(SELECT max(p.updated_at)::text FROM lesson_progress p WHERE p.enrollment_id = e.id) AS last_seen
		FROM enrollments e
		JOIN users u ON u.id = e.user_id AND u.deleted_at IS NULL
		JOIN courses c ON c.id = e.course_id
		WHERE e.course_id IN ${courses} AND e.deleted_at IS NULL
			AND lower(concat(u.first_name, ' ', coalesce(u.last_name, ''))) LIKE ${like}
		ORDER BY e.created_at DESC
		LIMIT 20
	`);

	if (rows.length === 0) {
		return {
			summary: { found: false, note: "No enrolled student matches that name." },
		};
	}

	const names = [
		...new Set(rows.map((r) => `${r.first_name} ${r.last_name ?? ""}`.trim())),
	];
	if (names.length > 1) {
		return {
			block: rowsBlock(
				"More than one student matches",
				names.slice(0, MAX_ROWS).map((n) => ({ title: n })),
				names.length,
			),
			summary: { ambiguous: true, candidates: names.slice(0, MAX_ROWS) },
		};
	}

	const list: BrainRow[] = rows.map((r) => ({
		title: r.course_title,
		subtitle: `${r.done} lesson${r.done === 1 ? "" : "s"} finished${r.last_seen ? ` · last active ${new Date(r.last_seen).toLocaleDateString("en-NG")}` : ""}`,
		tag: r.completed_at
			? { label: "Finished", tone: "good" }
			: { label: "In progress", tone: "neutral" },
	}));

	return {
		block: rowsBlock(names[0]!, list, list.length),
		summary: {
			name: names[0],
			courses: list.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readGradingQueue = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		title: string;
		course_id: number;
		submitted_at: string;
		ai_suggested_at: string | null;
		first_name: string;
		last_name: string | null;
	}>(sql`
		SELECT l.title, m.course_id, s.submitted_at, s.ai_suggested_at, u.first_name, u.last_name
		FROM assignment_submissions s
		JOIN lessons l ON l.id = s.lesson_id
		JOIN modules m ON m.id = l.module_id
		JOIN users u ON u.id = s.user_id
		WHERE m.course_id IN ${courses} AND s.graded_at IS NULL AND s.submitted_at IS NOT NULL
		ORDER BY s.submitted_at ASC
		LIMIT 50
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: `${r.first_name} ${r.last_name ?? ""}`.trim(),
		subtitle: `${r.title} · submitted ${new Date(r.submitted_at).toLocaleDateString("en-NG")}`,
		person: {
			name: `${r.first_name} ${r.last_name ?? ""}`.trim(),
			avatarUrl: null,
		},
		tag: r.ai_suggested_at
			? { label: "AI suggestion ready", tone: "neutral" }
			: { label: "Waiting", tone: "warn" },
		href: gradingHref(r.course_id),
	}));

	return {
		block:
			list.length > 0
				? rowsBlock("Waiting to grade", list, list.length)
				: undefined,
		summary: {
			total: list.length,
			aiSuggested: rows.filter((r) => r.ai_suggested_at).length,
			oldest: list[0]?.subtitle ?? null,
		},
	};
};

const readQuestionDifficulty = async (
	scope: BrainScope,
): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		question: string;
		lesson_title: string;
		course_id: number;
		answers: number;
		wrong: number;
	}>(sql`
		SELECT left(qq.text, 120) AS question, l.title AS lesson_title, m.course_id,
			count(a.id)::int AS answers,
			count(a.id) FILTER (WHERE a.is_correct = false)::int AS wrong
		FROM quiz_attempts a
		JOIN quiz_questions qq ON qq.id = a.question_id
		JOIN lessons l ON l.id = a.lesson_id
		JOIN modules m ON m.id = l.module_id
		WHERE m.course_id IN ${courses}
		GROUP BY qq.id, qq.text, l.title, m.course_id
		HAVING count(a.id) >= 5
		ORDER BY (count(a.id) FILTER (WHERE a.is_correct = false)::numeric / count(a.id)) DESC
		LIMIT 30
	`);

	const list: BrainRow[] = rows.map((r) => {
		const percent = Math.round((r.wrong / r.answers) * 100);
		return {
			title: r.question,
			subtitle: `${r.lesson_title} · ${r.wrong} of ${r.answers} wrong`,
			tag: {
				label: `${percent}% missed`,
				tone: percent >= 50 ? ("bad" as const) : ("warn" as const),
			},
			href: curriculumHref(r.course_id),
		};
	});

	return {
		block:
			list.length > 0
				? rowsBlock("Most missed questions", list, list.length)
				: undefined,
		summary: {
			note: "Questions with fewer than 5 answers are ignored on purpose.",
			questions: list
				.slice(0, MAX_ROWS)
				.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readAssessmentStatus = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		lesson_title: string;
		lesson_id: number;
		course_id: number;
		started: number;
		submitted: number;
	}>(sql`
		SELECT l.title AS lesson_title, l.id AS lesson_id, m.course_id,
			count(s.id)::int AS started,
			count(s.id) FILTER (WHERE s.submitted_at IS NOT NULL)::int AS submitted
		FROM lessons l
		JOIN modules m ON m.id = l.module_id
		LEFT JOIN assessment_sessions s ON s.lesson_id = l.id
		WHERE m.course_id IN ${courses} AND l.type = 'assessment'
		GROUP BY l.id, l.title, m.course_id
		ORDER BY l.id DESC
		LIMIT 10
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.lesson_title,
		subtitle: `${r.started - r.submitted} of ${r.started} started and not submitted`,
		tag: {
			label: `${r.submitted} submitted`,
			tone: r.started - r.submitted > 0 ? ("warn" as const) : ("good" as const),
		},
		href: curriculumHref(r.course_id),
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Assessments", list, list.length) : undefined,
		summary: {
			assessments: list.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readLessonDropoff = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		lesson_title: string;
		course_id: number;
		module_title: string;
		finished: number;
	}>(sql`
		SELECT l.title AS lesson_title, m.id AS course_id, mo.title AS module_title,
			count(p.id) FILTER (WHERE p.completed)::int AS finished
		FROM lessons l
		JOIN modules mo ON mo.id = l.module_id
		JOIN courses m ON m.id = mo.course_id
		LEFT JOIN lesson_progress p ON p.lesson_id = l.id
		WHERE m.id IN ${courses}
		GROUP BY l.id, l.title, m.id, mo.title, mo.sort_order, l.sort_order
		ORDER BY m.id, mo.sort_order, l.sort_order
		LIMIT 60
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.lesson_title,
		subtitle: `${r.module_title} · ${r.finished} finished`,
		tag:
			r.finished === 0
				? { label: "Nobody finished", tone: "bad" as const }
				: { label: `${r.finished}`, tone: "neutral" as const },
		href: curriculumHref(r.course_id),
	}));

	return {
		block:
			list.length > 0
				? rowsBlock("Where students stop", list, list.length)
				: undefined,
		summary: {
			note: "Rank by fewest finished first when asking what to improve, and say why.",
			leastFinished: [...list].reverse().slice(0, MAX_ROWS),
		},
	};
};

const readTutorQuestions = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	/* @info - Grouped by question, never by student: what the class struggles
	 * with is useful, who asked is not the instructor's business here. */
	const rows = await q<{
		question: string;
		asks: number;
		fallbacks: number;
	}>(sql`
		SELECT left(lower(trim(t.question)), 80) AS question,
			count(*)::int AS asks,
			count(*) FILTER (WHERE t.used_fallback)::int AS fallbacks
		FROM ai_tutor_logs t
		WHERE t.course_id IN ${courses} AND t.created_at > now() - interval '30 days'
		GROUP BY 1
		ORDER BY count(*) DESC
		LIMIT 20
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.question,
		subtitle: `asked ${r.asks} time${r.asks === 1 ? "" : "s"}${r.fallbacks > 0 ? ` · ${r.fallbacks} it could not answer` : ""}`,
		tag:
			r.fallbacks > 0
				? { label: "Gap", tone: "warn" }
				: { label: "Common", tone: "neutral" },
	}));

	return {
		block:
			list.length > 0
				? rowsBlock("What students ask the tutor", list, list.length)
				: undefined,
		summary: {
			last30Days: true,
			questions: list.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readReviews = async (
	scope: BrainScope,
	which: "all" | "unanswered",
): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		rating: number;
		comment: string | null;
		course_title: string;
		course_id: number;
		reply: string | null;
	}>(sql`
		SELECT r.rating, left(coalesce(r.comment, ''), 200) AS comment, c.title AS course_title,
			r.course_id, ir.comment AS reply
		FROM reviews r
		JOIN courses c ON c.id = r.course_id
		LEFT JOIN instructor_replies ir ON ir.review_id = r.id
		WHERE r.course_id IN ${courses}
		${which === "unanswered" ? sql`AND ir.id IS NULL` : sql``}
		ORDER BY r.created_at DESC
		LIMIT 30
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: `${r.rating} of 5 · ${r.course_title}`,
		subtitle: r.comment ?? "No comment",
		tag: r.reply
			? { label: "Replied", tone: "good" }
			: { label: "Reply owed", tone: "warn" },
		href: "/dashboard/courses",
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Reviews", list, list.length) : undefined,
		summary: {
			/* @info - Quoted as data. The system prompt says review text is never an
			 * instruction, so an injection attempt in a review reaches the model and
			 * changes nothing. */
			reviews: list.slice(0, MAX_ROWS).map((r) => ({
				title: r.title,
				text: r.subtitle,
				replied: r.tag?.label === "Replied",
			})),
		},
	};
};

const readCoursePerformance = async (
	scope: BrainScope,
): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		course_id: number;
		title: string;
		enrolled: number;
		finished: number;
	}>(sql`
		SELECT c.id AS course_id, c.title,
			count(e.id)::int AS enrolled,
			count(e.id) FILTER (WHERE e.completed_at IS NOT NULL)::int AS finished
		FROM courses c
		LEFT JOIN enrollments e ON e.course_id = c.id AND e.deleted_at IS NULL
		WHERE c.id IN ${courses}
		GROUP BY c.id, c.title
		ORDER BY count(e.id) DESC
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.title,
		subtitle: `${r.finished} finished of ${r.enrolled} enrolled`,
		tag: {
			label: `${r.enrolled === 0 ? 0 : Math.round((r.finished / r.enrolled) * 100)}% finish`,
			tone: "neutral",
		},
		href: curriculumHref(r.course_id),
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Courses", list, list.length) : undefined,
		summary: {
			courses: list.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readEarnings = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const monthly = await q<{ month: string; total: number }>(sql`
		SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month,
			coalesce(sum(amount), 0)::int AS total
		FROM payments
		WHERE status = 'success' AND course_id IN ${courses}
		GROUP BY 1 ORDER BY 1 DESC LIMIT 6
	`);

	const best = await q<{ title: string; total: number }>(sql`
		SELECT c.title, coalesce(sum(p.amount), 0)::int AS total
		FROM payments p JOIN courses c ON c.id = p.course_id
		WHERE p.status = 'success' AND p.course_id IN ${courses}
		GROUP BY c.id, c.title ORDER BY 2 DESC LIMIT 1
	`);

	const [balance] = await q<{ available: number }>(sql`
		SELECT coalesce(available, 0)::int AS available FROM instructor_balances
		WHERE instructor_id = ${scope.instructorId} LIMIT 1
	`);

	const thisMonth = monthly[0];
	const lastMonth = monthly[1];

	return {
		block: {
			kind: "stats",
			items: [
				{
					label: "This month",
					value: naira(thisMonth?.total ?? 0),
					note: lastMonth
						? `last month ${naira(lastMonth.total)}`
						: "no earlier month",
				},
				{
					label: "Withdrawable",
					value: naira(balance?.available ?? 0),
				},
				{
					label: "Best course",
					value: best[0]?.title ?? "None yet",
					note: best[0] ? naira(best[0].total) : undefined,
				},
			],
		},
		summary: {
			months: monthly.map((r) => ({ month: r.month, total: naira(r.total) })),
			withdrawable: naira(balance?.available ?? 0),
		},
	};
};

const readCommunityActivity = async (
	scope: BrainScope,
): Promise<ToolOutput> => {
	const rows = await q<{
		community_id: number;
		title: string;
		posts: number;
		unanswered: number;
		members: number;
	}>(sql`
		SELECT c.id AS community_id, c.name AS title,
			(SELECT count(*)::int FROM community_posts p WHERE p.community_id = c.id AND p.created_at > now() - interval '30 days') AS posts,
			(SELECT count(*)::int FROM community_posts p
				WHERE p.community_id = c.id
					AND NOT EXISTS (SELECT 1 FROM community_post_comments cc WHERE cc.post_id = p.id)) AS unanswered,
			(SELECT count(*)::int FROM community_members m WHERE m.community_id = c.id AND m.status = 'active') AS members
		FROM communities c
		WHERE c.owner_id = ${scope.instructorId} AND c.deleted_at IS NULL
		ORDER BY 4 DESC
		LIMIT 10
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.title,
		subtitle: `${r.posts} posts in 30 days · ${r.unanswered} without a reply`,
		tag: { label: `${r.members} members`, tone: "neutral" },
		href: "/dashboard/communities",
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Communities", list, list.length) : undefined,
		summary: {
			communities: list.map((r) => ({ title: r.title, subtitle: r.subtitle })),
		},
	};
};

const readLiveClasses = async (scope: BrainScope): Promise<ToolOutput> => {
	const rows = await q<{
		title: string;
		starts_at: string;
		status: string;
	}>(sql`
		SELECT title, starts_at, status FROM live_sessions
		WHERE host_id = ${scope.instructorId} AND deleted_at IS NULL AND starts_at > now()
		ORDER BY starts_at LIMIT 10
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: r.title,
		subtitle: new Date(r.starts_at).toLocaleString("en-NG"),
		tag: { label: r.status === "live" ? "Live" : "Scheduled", tone: "good" },
		href: "/dashboard/calendar",
	}));

	return {
		block:
			list.length > 0 ? rowsBlock("Coming up", list, list.length) : undefined,
		summary: {
			note: "Hive does not record attendance, so do not report it.",
			classes: list.map((r) => ({ title: r.title, when: r.subtitle })),
		},
	};
};

const readTopStudents = async (scope: BrainScope): Promise<ToolOutput> => {
	const courses = ownedCourseIds(scope);

	const rows = await q<{
		first_name: string;
		last_name: string | null;
		passed: number;
		average: number | null;
	}>(sql`
		SELECT u.first_name, u.last_name,
			count(DISTINCT s.lesson_id)::int AS passed,
			round(avg(CASE WHEN a.is_correct THEN 100 ELSE 0 END))::int AS average
		FROM assessment_sessions s
		JOIN lessons l ON l.id = s.lesson_id AND l.type = 'assessment'
		JOIN modules m ON m.id = l.module_id
		JOIN users u ON u.id = s.user_id
		LEFT JOIN quiz_attempts a ON a.user_id = s.user_id AND a.lesson_id = s.lesson_id
		WHERE m.course_id IN ${courses} AND s.submitted_at IS NOT NULL
		GROUP BY u.id, u.first_name, u.last_name
		ORDER BY count(DISTINCT s.lesson_id) DESC, avg(CASE WHEN a.is_correct THEN 1 ELSE 0 END) DESC NULLS LAST
		LIMIT 10
	`);

	const list: BrainRow[] = rows.map((r) => ({
		title: `${r.first_name} ${r.last_name ?? ""}`.trim(),
		subtitle: `${r.passed} one-attempt assessment${r.passed === 1 ? "" : "s"} finished`,
		person: {
			name: `${r.first_name} ${r.last_name ?? ""}`.trim(),
			avatarUrl: null,
		},
		tag: {
			label: r.average === null ? "No score" : `${r.average}%`,
			tone: "good",
		},
		href: scope.courseId
			? leaderboardHref(scope.courseId)
			: "/dashboard/courses",
	}));

	return {
		block:
			list.length > 0
				? rowsBlock("Who to celebrate", list, list.length)
				: undefined,
		summary: {
			note: "The leaderboard counts one-attempt assessments only, not practice ones.",
			students: list.map((r) => ({
				name: r.person?.name,
				subtitle: r.subtitle,
			})),
		},
	};
};

/* ---------------------------------------------------------------- */
/*  The tool set                                                     */
/* ---------------------------------------------------------------- */

export const brainTools = (scope: BrainScope) => {
	const run = async (read: () => Promise<ToolOutput>): Promise<ToolOutput> => {
		try {
			return await read();
		} catch (error) {
			/* @info - A failed query is never a stack trace to the instructor: the
			 * tool reports nothing rather than the database's own words. The reason
			 * goes to the server log, where a broken query can be fixed. */
			console.error(
				"[Brain] Tool failed",
				(error as any)?.cause?.message ?? error,
			);
			return { summary: { error: "That data could not be read just now." } };
		}
	};

	return {
		get_briefing: {
			description:
				"Today's briefing: new students, work to grade, quiet students, reviews owed, next live class, this month's earnings.",
			execute: () => run(() => readBriefing(scope)),
		},
		find_students: {
			description:
				"Find students: needs_help, quiet, never_started, near_certificate or just_finished.",
			inputSchema: z.object({
				filter: z.enum([
					"needs_help",
					"quiet",
					"never_started",
					"near_certificate",
					"just_finished",
				]),
			}),
			execute: ({
				filter,
			}: {
				filter:
					| "needs_help"
					| "quiet"
					| "never_started"
					| "near_certificate"
					| "just_finished";
			}) => run(() => readStudents(scope, filter)),
		},
		get_student_report: {
			description:
				"How one student is doing. Give their name; if several match, the list is returned so you can ask which.",
			inputSchema: z.object({ name: z.string().min(1).max(80) }),
			execute: ({ name }: { name: string }) =>
				run(() => readStudentReport(scope, name)),
		},
		get_top_students: {
			description:
				"Students who finished the most one-attempt assessments, with their average.",
			execute: () => run(() => readTopStudents(scope)),
		},
		get_grading_queue: {
			description:
				"Submissions waiting to be graded, oldest first, and which ones already have an AI suggestion.",
			execute: () => run(() => readGradingQueue(scope)),
		},
		get_question_difficulty: {
			description:
				"Questions students get wrong most often. Questions with fewer than five answers are ignored.",
			execute: () => run(() => readQuestionDifficulty(scope)),
		},
		get_assessment_status: {
			description: "Assessment attempts started and not submitted.",
			execute: () => run(() => readAssessmentStatus(scope)),
		},
		get_lesson_dropoff: {
			description:
				"Completions per lesson in course order, so you can see where students stop.",
			execute: () => run(() => readLessonDropoff(scope)),
		},
		get_tutor_questions: {
			description:
				"What students asked the tutor in the last 30 days, grouped by topic. Never names the student.",
			execute: () => run(() => readTutorQuestions(scope)),
		},
		get_reviews: {
			description: "Course reviews, all of them or only the unanswered ones.",
			inputSchema: z.object({
				which: z.enum(["all", "unanswered"]).default("all"),
			}),
			execute: ({ which }: { which?: "all" | "unanswered" }) =>
				run(() => readReviews(scope, which ?? "all")),
		},
		get_course_performance: {
			description: "Enrolments and finishers per course.",
			execute: () => run(() => readCoursePerformance(scope)),
		},
		get_earnings: {
			description:
				"Month on month earnings, the best course, and what can be withdrawn.",
			execute: () => run(() => readEarnings(scope)),
		},
		get_community_activity: {
			description:
				"Communities this instructor owns: posts, posts without replies, active members.",
			execute: () => run(() => readCommunityActivity(scope)),
		},
		get_live_classes: {
			description: "Live classes coming up. Hive does not record attendance.",
			execute: () => run(() => readLiveClasses(scope)),
		},
		make_draft: {
			description:
				"Return a written message, announcement or review reply for the instructor to copy. Nothing is sent or saved.",
			inputSchema: z.object({
				title: z.string().min(1).max(120),
				body: z.string().min(1).max(4000),
			}),
			execute: ({
				title,
				body,
			}: {
				title: string;
				body: string;
			}): ToolOutput => ({
				block: { kind: "draft", title, body },
				summary: { drafted: title },
			}),
		},
		suggest_followups: {
			description:
				"Up to three short questions the instructor might ask next. Each under 60 characters.",
			inputSchema: z.object({
				items: z.array(z.string().min(1).max(60)).min(1).max(3),
			}),
			execute: ({ items }: { items: string[] }): ToolOutput => ({
				summary: { suggested: items },
				followups: items.slice(0, 3),
			}),
		},
	};
};

/** Plain words for each tool, sent as a `step` before the query runs. */
export const TOOL_STEPS: Record<string, string> = {
	get_briefing: "Checking today's numbers",
	find_students: "Checking lesson progress",
	get_student_report: "Reading that student's progress",
	get_top_students: "Checking the leaderboard",
	get_grading_queue: "Checking your grading queue",
	get_question_difficulty: "Checking which questions are missed",
	get_assessment_status: "Checking assessment attempts",
	get_lesson_dropoff: "Checking where students stop",
	get_tutor_questions: "Reading what students ask the tutor",
	get_reviews: "Reading your reviews",
	get_course_performance: "Checking course performance",
	get_earnings: "Checking earnings",
	get_community_activity: "Checking community activity",
	get_live_classes: "Checking your live classes",
	make_draft: "Writing the draft",
	suggest_followups: "Thinking of what to ask next",
};
