/**
 * Dev fixture seeder — the accounts you log in as, wired together the way the
 * product expects: an instructor who owns two communities and a course in each,
 * a student who is a member of both and enrolled in both, and a parent linked to
 * that student and a member of the community whose course their child is taking.
 *
 * Re-runnable: it deletes its own fixture (accounts, communities, courses) and
 * rebuilds it, so the result is the same every time and never doubles up. The
 * namespace is `dev-*@hive.dev` plus `dev-*` slugs; the `dashboard-case-*`
 * fixtures belong to another seeder and are left alone.
 *
 * Run it with `npm run seed:dev` after `npm run migrate`.
 */
import { hash } from "@node-rs/argon2";
import { Pool } from "pg";
import { config } from "@/config";
import { MEMORY_COST, PARALLELISM, TIME_COST } from "@/constants";

const pool = new Pool({ connectionString: config.db.uri });

const rows = async (sql: string, params: unknown[] = []) =>
	(await pool.query(sql, params)).rows as any[];
const row = async (sql: string, params: unknown[] = []) =>
	(await rows(sql, params))[0];

/** @info - One password for every dev account. It is in this file on purpose:
 *         it is a local fixture, and remembering four is worse than one. */
const DEV_PASSWORD = "Dev@1234";

/** @info - `hive.dev` rather than a `.com`: a seeded address should never be
 *         something that could route to a real mailbox if a dev flow sends mail. */
const DOMAIN = "hive.dev";

const ACCOUNTS = [
	{
		key: "admin",
		first: "Dev",
		last: "Admin",
		email: `dev-admin@${DOMAIN}`,
		role: "admin",
	},
	{
		key: "instructor",
		first: "Dev",
		last: "Instructor",
		email: `dev-instructor@${DOMAIN}`,
		role: "instructor",
	},
	{
		key: "student",
		first: "Dev",
		last: "Student",
		email: `dev-student@${DOMAIN}`,
		role: "student",
	},
	{
		key: "parent",
		first: "Dev",
		last: "Parent",
		email: `dev-parent@${DOMAIN}`,
		role: "parent",
	},
] as const;

/** @info - The fixture's own rows, matched by email so a half-seeded database
 *         from an older run is cleaned up too, not only what this version writes. */
const FIXTURE_EMAILS = [
	`dev-admin@${DOMAIN}`,
	`dev-instructor@${DOMAIN}`,
	`dev-student@${DOMAIN}`,
	`dev-student2@${DOMAIN}`,
	`dev-parent@${DOMAIN}`,
];

/* ---------------------------------------------------------------- */
/*  Preflight                                                        */
/* ---------------------------------------------------------------- */

/* @info - The assessment lesson type and its time limit arrive with migration
 * 0032. Failing here, by name, beats a foreign-key or enum error halfway through
 * the seed with half a fixture on disk. */
const preflight = await row(
	`SELECT
		EXISTS (
			SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
			WHERE t.typname = 'lesson_type' AND e.enumlabel = 'assessment'
		) AS has_assessment,
		EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_name = 'lessons' AND column_name = 'time_limit_minutes'
		) AS has_time_limit`,
);
if (!preflight?.has_assessment || !preflight?.has_time_limit) {
	console.error(
		"✖ This database is missing migration 0032 (assessment lessons).\n" +
			"  Run `npm run migrate` first, then seed again.",
	);
	await pool.end();
	process.exit(1);
}

/* ---------------------------------------------------------------- */
/*  Clear the old fixture                                            */
/* ---------------------------------------------------------------- */

/* @info - courses.instructor_id and communities.owner_id are ON DELETE RESTRICT,
 * so the owned rows go first; deleting the users then cascades memberships,
 * enrolments, progress, attempts, submissions, links and profile rows. */
await rows(
	`DELETE FROM courses WHERE instructor_id IN
		(SELECT id FROM users WHERE email = ANY($1))`,
	[FIXTURE_EMAILS],
);
await rows(
	`DELETE FROM communities WHERE owner_id IN
		(SELECT id FROM users WHERE email = ANY($1))`,
	[FIXTURE_EMAILS],
);
/* @info - Anything an old run left owned by someone else but keeping the fixture's
 * slugs (a hand-made course dropped into dev-community) would otherwise collide
 * with the inserts below. */
await rows(
	`DELETE FROM courses WHERE slug IN
		('dev-web-foundations', 'dev-sql-for-analysts', 'dev-course-start',
		 'dev-course-paid', 'dev-course-draft')`,
);
await rows(
	`DELETE FROM communities WHERE slug IN ('dev-academy', 'dev-data-guild', 'dev-community')`,
);
await rows(
	`DELETE FROM users WHERE email = ANY($1)`,
	[FIXTURE_EMAILS],
);

/* ---------------------------------------------------------------- */
/*  Accounts                                                         */
/* ---------------------------------------------------------------- */

const passwordHash = await hash(DEV_PASSWORD, {
	memoryCost: MEMORY_COST,
	parallelism: PARALLELISM,
	timeCost: TIME_COST,
});

const userIds: Record<string, number> = {};
for (const account of ACCOUNTS) {
	const created = await row(
		`INSERT INTO users (first_name, last_name, email, password_hash, onboarded)
		 VALUES ($1, $2, $3, $4, true)
		 RETURNING id`,
		[account.first, account.last, account.email, passwordHash],
	);
	userIds[account.key] = created.id as number;

	await rows(`INSERT INTO user_roles (user_id, role) VALUES ($1, $2)`, [
		created.id,
		account.role,
	]);
}

/* @info - `instructor_profiles` needs a row per instructor, and the admin also
 * holds the instructor role: `requireInstructor` gates the course builder by
 * reading user_roles. */
for (const [key, isAdmin] of [
	["admin", true],
	["instructor", false],
] as const) {
	await rows(
		`INSERT INTO user_roles (user_id, role) VALUES ($1, 'instructor')
		 ON CONFLICT (user_id, role) DO NOTHING`,
		[userIds[key]],
	);
	await rows(
		`INSERT INTO instructor_profiles (user_id, is_admin) VALUES ($1, $2)`,
		[userIds[key], isAdmin],
	);
}

/** @info - A missing account id is a broken seed, not an empty fixture: fail here
 *  rather than writing rows with `undefined` into a foreign key. */
const userId = (key: string): number => {
	const found = userIds[key];
	if (!found) throw new Error(`seed: the ${key} account was not created`);
	return found;
};

const instructorId = userId("instructor");
const studentId = userId("student");
const parentId = userId("parent");

/* ---------------------------------------------------------------- */
/*  Communities                                                      */
/* ---------------------------------------------------------------- */

const makeCommunity = async (input: {
	slug: string;
	name: string;
	description: string;
	isPaid?: boolean;
	price?: number;
}) =>
	(
		await row(
			`INSERT INTO communities (
				owner_id, name, slug, visibility, description, category,
				is_paid, price, requires_approval
			 )
			 VALUES ($1, $2, $3, 'public', $4, 'Development', $5, $6, false)
			 RETURNING id`,
			[
				instructorId,
				input.name,
				input.slug,
				input.description,
				input.isPaid ?? false,
				input.price ?? null,
			],
		)
	).id as number;

const joinCommunity = async (
	communityId: number,
	memberId: number,
	role: "instructor" | "student" | "parent",
	memberRole: "owner" | "member",
) =>
	rows(
		`INSERT INTO community_members (community_id, user_id, role, member_role, status)
		 VALUES ($1, $2, $3, $4, 'active')
		 ON CONFLICT (community_id, user_id) DO NOTHING`,
		[communityId, memberId, role, memberRole],
	);

/* @info - Two communities, the cap this fixture is allowed: one free and public,
 * one paid, both owned by the same instructor so the instructor dashboard has a
 * real portfolio. */
const academyId = await makeCommunity({
	slug: "dev-academy",
	name: "Dev Academy",
	description:
		"A free community for people learning to build for the web, one project at a time.",
});
const guildId = await makeCommunity({
	slug: "dev-data-guild",
	name: "Data Guild",
	description: "Weekly SQL and analytics practice with feedback on real datasets.",
	isPaid: true,
	price: 200_000,
});

/* @info - The student is in BOTH communities, because they are enrolled in a
 * course in each and a course's chat is gated on membership. The parent is in the
 * academy only: it is the community whose course their child is taking, so the
 * parent screens have something to open and nothing they should not see. */
await joinCommunity(academyId, instructorId, "instructor", "owner");
await joinCommunity(academyId, studentId, "student", "member");
await joinCommunity(academyId, parentId, "parent", "member");
await joinCommunity(guildId, instructorId, "instructor", "owner");
await joinCommunity(guildId, studentId, "student", "member");

/* ---------------------------------------------------------------- */
/*  Courses                                                          */
/* ---------------------------------------------------------------- */

const makeCourse = async (input: {
	slug: string;
	title: string;
	subtitle: string;
	description: string;
	communityId: number;
	price: number;
	isFree: boolean;
}) =>
	(
		await row(
			`INSERT INTO courses (
				instructor_id, community_id, title, slug, subtitle, description,
				category, difficulty, visibility, price, is_free, status,
				offer_certificate, min_completion_percent, min_quiz_score_percent
			 )
			 VALUES ($1, $2, $3, $4, $5, $6, 'Development', 'beginner', 'public',
				$7, $8, 'published', true, 80, 70)
			 RETURNING id`,
			[
				instructorId,
				input.communityId,
				input.title,
				input.slug,
				input.subtitle,
				input.description,
				input.price,
				input.isFree,
			],
		)
	).id as number;

const webCourseId = await makeCourse({
	slug: "dev-web-foundations",
	title: "Web Foundations",
	subtitle: "Build your first page, then your first app",
	description:
		"HTML, CSS and the shape of a React app, with a quiz, an assessment and a capstone.",
	communityId: academyId,
	price: 0,
	isFree: true,
});
const sqlCourseId = await makeCourse({
	slug: "dev-sql-for-analysts",
	title: "SQL for Analysts",
	subtitle: "Ask real questions of real tables",
	description:
		"Selecting, joining and grouping, practised on a small warehouse you can query.",
	communityId: guildId,
	price: 500_000,
	isFree: false,
});

const makeModule = async (courseId: number, title: string, sortOrder: number) =>
	(
		await row(
			`INSERT INTO modules (course_id, title, sort_order) VALUES ($1, $2, $3) RETURNING id`,
			[courseId, title, sortOrder],
		)
	).id as number;

const makeLesson = async (input: {
	moduleId: number;
	title: string;
	type: "text" | "video" | "quiz" | "assessment" | "assignment";
	sortOrder: number;
	status?: "draft" | "published";
	freePreview?: boolean;
	videoUrl?: string | null;
	timeLimitMinutes?: number | null;
	/** @info - Text lessons are read out of `description`, which the editor writes
	 * as HTML; a text lesson without it renders "No content yet". */
	description?: string;
}) =>
	(
		await row(
			`INSERT INTO lessons (
				module_id, title, type, sort_order, status, free_preview,
				duration, video_url, time_limit_minutes, description
			 )
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
			 RETURNING id`,
			[
				input.moduleId,
				input.title,
				input.type,
				input.sortOrder,
				input.status ?? "published",
				input.freePreview ?? false,
				"10 min",
				input.videoUrl ?? null,
				input.timeLimitMinutes ?? null,
				input.description ?? null,
			],
		)
	).id as number;

const insertQuestions = async (
	lessonId: number,
	list: Array<{ text: string; options: string[]; correct: string }>,
) => {
	const ids: number[] = [];
	for (const [index, item] of list.entries()) {
		const created = await row(
			`INSERT INTO quiz_questions (lesson_id, type, text, options, correct_answer, points, sort_order)
			 VALUES ($1, 'multiple', $2, $3, $4, 1, $5)
			 RETURNING id`,
			[lessonId, item.text, JSON.stringify(item.options), item.correct, index],
		);
		ids.push(created.id as number);
	}
	return ids;
};

/* ── Web Foundations: one of every lesson type ────────────────── */

const foundations = await makeModule(webCourseId, "Foundations", 0);
const welcomeLessonId = await makeLesson({
	moduleId: foundations,
	title: "Welcome",
	type: "text",
	sortOrder: 0,
	freePreview: true,
	description: `<h2>Welcome to Web Foundations</h2>
<p>This course takes you from an empty file to a page you can put in front of people. Every lesson is short on purpose: read it, do the exercise, move on.</p>
<p>You will need a browser and a code editor. Nothing else.</p>
<ul><li>Foundations: how the page is built</li><li>Graded work: the quiz, the assessment and the capstone</li></ul>`,
});
const howItWorksLessonId = await makeLesson({
	moduleId: foundations,
	title: "How the course works",
	type: "video",
	sortOrder: 1,
	videoUrl: "https://example.test/dev/welcome.mp4",
});

const gradedWork = await makeModule(webCourseId, "Graded work", 1);
const quizLessonId = await makeLesson({
	moduleId: gradedWork,
	title: "Module quiz",
	type: "quiz",
	sortOrder: 0,
});
const quizQuestionIds = await insertQuestions(quizLessonId, [
	{
		text: "Which hook holds state in a React function component?",
		options: ["useState", "useFetch", "useStore", "useStateful"],
		correct: "useState",
	},
	{
		text: "What does `await` do?",
		options: [
			"Pauses until the promise settles",
			"Blocks the thread",
			"Copies a value",
		],
		correct: "Pauses until the promise settles",
	},
	{
		text: "Which of these is NOT a JavaScript primitive?",
		options: ["object", "string", "number"],
		correct: "object",
	},
]);

const assessmentLessonId = await makeLesson({
	moduleId: gradedWork,
	title: "Final assessment",
	type: "assessment",
	sortOrder: 1,
	timeLimitMinutes: 30,
});
/* @info - Named, because the seeded answers below refer to these questions by
 * text: one source of truth for what the paper is. */
const ASSESSMENT_QUESTIONS = [
	{
		text: "Which command lists the files in a directory?",
		options: ["ls", "cd", "mv"],
		correct: "ls",
	},
	{
		text: "What is the point of a lockfile?",
		options: ["Reproducible installs", "Faster builds", "Smaller bundles"],
		correct: "Reproducible installs",
	},
];
const assessmentQuestionIds = await insertQuestions(
	assessmentLessonId,
	ASSESSMENT_QUESTIONS,
);

const assignmentLessonId = await makeLesson({
	moduleId: gradedWork,
	title: "Capstone submission",
	type: "assignment",
	sortOrder: 2,
});

/* @info - One draft lesson so the "drafts do not count" rule is visible without
 * authoring one by hand. */
await makeLesson({
	moduleId: gradedWork,
	title: "Coming soon (draft)",
	type: "text",
	sortOrder: 3,
	status: "draft",
});

/* ── SQL for Analysts: enough to open and click ───────────────── */

const sqlModule = await makeModule(sqlCourseId, "Querying", 0);
const sqlWelcomeLessonId = await makeLesson({
	moduleId: sqlModule,
	title: "Your first select",
	type: "text",
	sortOrder: 0,
	freePreview: true,
	description: `<h2>Your first select</h2>
<p>A query starts with what you want back. <code>select * from orders</code> returns every column of every row, which is rarely what you need.</p>
<p>Name the columns instead, then narrow the rows with a <code>where</code> clause. That is the whole shape of most analytics work.</p>`,
});
await makeLesson({
	moduleId: sqlModule,
	title: "Grouping and counting",
	type: "video",
	sortOrder: 1,
	videoUrl: "https://example.test/dev/sql.mp4",
});

/* @info - The app increments communities.course_count when a course is created
 * through it; a raw insert skips that, and the community page reads the column.
 * Without this the seeded community shows "Courses (0)" with a course inside it. */
/* @info - member_count is written once as 1 at creation and never maintained, so
 * a raw insert leaves it lying. The screens count from community_members, but the
 * column is what a fresh checkout without migration history shows. */
await rows(
	`UPDATE communities c
	 SET course_count = (SELECT count(*) FROM courses co WHERE co.community_id = c.id),
	     member_count = (SELECT count(*) FROM community_members m
	                     WHERE m.community_id = c.id AND m.status = 'active')
	 WHERE c.id IN ($1, $2)`,
	[academyId, guildId],
);

/* ---------------------------------------------------------------- */
/*  Enrolment, progress, attempts and sessions                       */
/* ---------------------------------------------------------------- */

const enroll = async (
	userId_: number,
	courseId: number,
	progressPercent: number,
) =>
	(
		await row(
			`INSERT INTO enrollments (user_id, course_id, progress_percent)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (user_id, course_id) DO UPDATE SET progress_percent = EXCLUDED.progress_percent
			 RETURNING id`,
			[userId_, courseId, progressPercent],
		)
	).id as number;

/* @info - The student is enrolled in both courses, so no screen greets them with
 * "you are not enrolled". One is well under way, one has just started. */
const webEnrollmentId = await enroll(studentId, webCourseId, 40);
await enroll(studentId, sqlCourseId, 0);

const completeLesson = async (enrollmentId: number, lessonId: number) => {
	await rows(
		`INSERT INTO lesson_progress (enrollment_id, lesson_id, completed, completed_at)
		 VALUES ($1, $2, true, now())
		 ON CONFLICT (enrollment_id, lesson_id) DO UPDATE SET completed = true, completed_at = now()`,
		[enrollmentId, lessonId],
	);
};

await completeLesson(webEnrollmentId, welcomeLessonId);
await completeLesson(webEnrollmentId, howItWorksLessonId);

const seedAnswer = async (input: {
	userId: number;
	lessonId: number;
	questionId: number;
	selectedAnswer: string;
	isCorrect: boolean;
}) =>
	rows(
		`INSERT INTO quiz_attempts (user_id, lesson_id, question_id, selected_answer, is_correct, attempted_at)
		 VALUES ($1, $2, $3, $4, $5, now())`,
		[
			input.userId,
			input.lessonId,
			input.questionId,
			input.selectedAnswer,
			input.isCorrect,
		],
	);

/** @info - Record one answer against a question named by its text, so the
 *  question lists can be reordered without attaching an answer to the wrong
 *  question: the failure is a thrown error, not a wrong score. */
const answerQuestion = async (input: {
	userId: number;
	lessonId: number;
	questionText: string;
	selectedAnswer: string;
	graded: boolean;
}) => {
	const question = await row(
		`SELECT id, correct_answer FROM quiz_questions WHERE lesson_id = $1 AND text = $2`,
		[input.lessonId, input.questionText],
	);
	if (!question) {
		throw new Error(
			`seed: no question "${input.questionText}" in lesson ${input.lessonId}`,
		);
	}
	await seedAnswer({
		userId: input.userId,
		lessonId: input.lessonId,
		questionId: question.id as number,
		selectedAnswer: input.selectedAnswer,
		isCorrect:
			input.graded &&
			input.selectedAnswer === (question.correct_answer as string),
	});
};

/* @info - Two of three right on the quiz: the grading tab shows a real score and
 * the certificate gate sees a quiz attempted but not passed. */
await answerQuestion({
	userId: studentId,
	lessonId: quizLessonId,
	questionText: "Which hook holds state in a React function component?",
	selectedAnswer: "useState",
	graded: true,
});
await answerQuestion({
	userId: studentId,
	lessonId: quizLessonId,
	questionText: "What does `await` do?",
	selectedAnswer: "Blocks the thread",
	graded: true,
});
await answerQuestion({
	userId: studentId,
	lessonId: quizLessonId,
	questionText: "Which of these is NOT a JavaScript primitive?",
	selectedAnswer: "object",
	graded: true,
});

/* @info - A submitted, graded assessment: this is what the certificate gate reads
 * and what a leaderboard would count. Both answers right, so the pass is real. */
await rows(
	`INSERT INTO assessment_sessions (user_id, lesson_id, started_at, submitted_at)
	 VALUES ($1, $2, now() - interval '25 minutes', now() - interval '5 minutes')
	 ON CONFLICT (user_id, lesson_id) DO UPDATE SET
		started_at = EXCLUDED.started_at, submitted_at = EXCLUDED.submitted_at`,
	[studentId, assessmentLessonId],
);
for (const question of ASSESSMENT_QUESTIONS) {
	await answerQuestion({
		userId: studentId,
		lessonId: assessmentLessonId,
		questionText: question.text,
		selectedAnswer: question.correct,
		graded: true,
	});
}

await rows(
	`INSERT INTO assignment_submissions (user_id, lesson_id, text, status, submitted_at)
	 VALUES ($1, $2, $3, 'submitted', now())`,
	[
		studentId,
		assignmentLessonId,
		"Seeded submission: the capstone lives in a repository, see the description.",
	],
);

/* @info - The parent is linked to the student and approved, so a parent-scoped
 * screen has a child to show instead of an empty account. */
await rows(
	`INSERT INTO parent_child_links (parent_id, student_id, linked_email, status)
	 VALUES ($1, $2, $3, 'active')`,
	[parentId, studentId, ACCOUNTS[2].email],
);

/* @info - One direct message from the instructor so Messages is not empty on the
 * first login. */
const [conversation] = await rows(
	`INSERT INTO conversations (type, title) VALUES ('direct', NULL) RETURNING id`,
);
if (conversation) {
	await rows(
		`INSERT INTO conversation_participants (conversation_id, user_id, role)
		 VALUES ($1, $2, 'instructor'), ($1, $3, 'student')`,
		[conversation.id, instructorId, studentId],
	);
	await rows(
		`INSERT INTO messages (conversation_id, sender_id, type, content)
		 VALUES ($1, $2, 'text', $3)`,
		[
			conversation.id,
			instructorId,
			"Welcome aboard. Post your capstone link here when you have it.",
		],
	);
}

/* @info - Other dev fixtures (the dashboard-case-* family) add the dev accounts
 * to their own communities and courses. The dev login is meant to be exactly two
 * communities and two courses, so stray memberships and enrolments are removed:
 * without this, "My Communities" greets you with nine and none of them explain
 * where they came from. */
await rows(
	`DELETE FROM community_members
	 WHERE user_id = ANY($1::int[]) AND community_id NOT IN ($2, $3)`,
	[[instructorId, studentId, parentId, userId("admin")], academyId, guildId],
);
await rows(
	`DELETE FROM enrollments
	 WHERE user_id = ANY($1::int[]) AND course_id NOT IN ($2, $3)`,
	[[instructorId, studentId, parentId, userId("admin")], webCourseId, sqlCourseId],
);

/* ---------------------------------------------------------------- */
/*  Self-check                                                       */
/* ---------------------------------------------------------------- */

/**
 * @info - Verify what was seeded, by counting it. A seeder that half-finishes is
 * worse than one that fails: the screens look populated and the missing rows
 * surface later as a mystery.
 */
const expectCount = async (
	label: string,
	sql: string,
	expected: number,
	params: unknown[] = [],
) => {
	const found = Number((await row(sql, params))?.n ?? 0);
	if (found !== expected) {
		throw new Error(
			`seed: expected ${expected} ${label}, found ${found}. Re-run the seed.`,
		);
	}
	return found;
};

await expectCount(
	"dev accounts",
	`SELECT count(*)::int n FROM users WHERE email = ANY($1)`,
	ACCOUNTS.length,
	[FIXTURE_EMAILS],
);
await expectCount(
	"communities",
	`SELECT count(*)::int n FROM communities WHERE id = ANY($1::int[])`,
	2,
	[[academyId, guildId]],
);
await expectCount(
	"courses",
	`SELECT count(*)::int n FROM courses WHERE id = ANY($1::int[])`,
	2,
	[[webCourseId, sqlCourseId]],
);
await expectCount(
	"student memberships",
	`SELECT count(*)::int n FROM community_members
	 WHERE user_id = $1 AND status = 'active'`,
	2,
	[studentId],
);
await expectCount(
	"parent memberships",
	`SELECT count(*)::int n FROM community_members
	 WHERE user_id = $1 AND status = 'active'`,
	1,
	[parentId],
);
await expectCount(
	"student enrolments",
	`SELECT count(*)::int n FROM enrollments WHERE user_id = $1`,
	2,
	[studentId],
);
await expectCount(
	"parent link",
	`SELECT count(*)::int n FROM parent_child_links
	 WHERE parent_id = $1 AND student_id = $2 AND status = 'active'`,
	1,
	[parentId, studentId],
);
/* @info - Every course sits in a community the student can already see and every
 * course has at least one published lesson: this is the check that catches the
 * "not part of the community" experience before a human does. */
await expectCount(
	"courses in a community the student belongs to",
	`SELECT count(*)::int n FROM courses c
	 JOIN community_members m ON m.community_id = c.community_id
	 WHERE c.id = ANY($1::int[]) AND m.user_id = $2 AND m.status = 'active'`,
	2,
	[[webCourseId, sqlCourseId], studentId],
);
await expectCount(
	"published lessons",
	`SELECT count(*)::int n FROM lessons l
	 JOIN modules m ON m.id = l.module_id
	 WHERE m.course_id = ANY($1::int[]) AND l.status = 'published'`,
	7,
	[[webCourseId, sqlCourseId]],
);

/* ---------------------------------------------------------------- */
/*  What you got                                                     */
/* ---------------------------------------------------------------- */

console.log(`
✅ Seeded. Password for every account: ${DEV_PASSWORD}

   dev-admin@${DOMAIN}        admin (also holds the instructor role)
   dev-instructor@${DOMAIN}   instructor — owns both communities and both courses
   dev-student@${DOMAIN}      student    — member of both, enrolled in both
   dev-parent@${DOMAIN}       parent     — member of Dev Academy, linked to the student

   Community "Dev Academy"   (slug dev-academy)    free, public
     Course "Web Foundations" (slug dev-web-foundations) free — ${quizQuestionIds.length} quiz questions, ${assessmentQuestionIds.length} assessment questions (30 min), 1 draft lesson
   Community "Data Guild"    (slug dev-data-guild) paid ₦2,000 / month
     Course "SQL for Analysts" (slug dev-sql-for-analysts) ₦5,000 — student enrolled, just started

   Student progress: 2 of 5 published lessons complete in Web Foundations,
   quiz 2/3, assessment submitted and graded, capstone submitted.

   ids: communities=${academyId},${guildId} courses=${webCourseId},${sqlCourseId}
        lessons=welcome ${welcomeLessonId}, sql ${sqlWelcomeLessonId}
`);

await pool.end();
