import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
} from "drizzle-orm";
import { RelationalRepository } from "@/bases";
import { getDb } from "@/db/postgres.db";
import { LessonMeetingType, LessonType, UserRole } from "@/enums";
import { withPresignedUrl, withTransaction } from "@/helpers";
import { exportFileName } from "@/helpers/csv.helper";
import {
	throwBadRequestError,
	throwConflictError,
	throwForbiddenError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import { isGoogleDriveLink } from "@/helpers/google-drive.helper";
import { sanitizeRichText } from "@/helpers/sanitize-html.helper";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import {
	type LeaderboardModule,
	type LeaderboardSession,
	type LeaderboardStudent,
	rankLeaderboard,
} from "@/modules/assessments/leaderboard";
import { leaderboardToCsv } from "@/modules/assessments/leaderboard-csv";
import { communities } from "@/modules/communities/community.model";
import { assertPublishTarget } from "@/modules/communities/community-publish-target";
import {
	lessonStudentWork,
	moduleLessonRows,
	studentWorkSummary,
} from "./lesson-work";
import { isModuleLocked, unlockAtFrom } from "./module-unlock";

/**
 * @info - What a student may know about a lesson whose module has not opened yet.
 *
 * Built as an object literal rather than by deleting keys from a full row: a lesson carries
 * video, PDF, PPTX and Drive URLs, a description, settings and, for a quiz, answers. A
 * subtraction can be wrong in one place and leak the whole paper; seven named keys cannot.
 * The status is the literal `locked`, never `published`, so no client can mistake a stub for
 * a lesson it is allowed to open, and the reason travels with it for the dialog.
 */
/* @info - A locked module's lesson payload is an ALLOWLIST: these eight keys, no content,
 * and nothing a future column adds by accident. It cannot be a blocklist of hidden fields,
 * because a blocklist leaks the next field someone adds; a key belongs here only when it is
 * added deliberately, and the test asserts this exact set.
 * See 2026-10-08-counts-locked-curriculum-bulk-invite-design.md. */
const toLockedLessonStub = (lesson: any, unlockAt: Date | string | null) => ({
	id: lesson.id,
	title: lesson.title,
	type: lesson.type,
	duration: lesson.duration,
	sortOrder: lesson.sortOrder,
	status: "locked" as const,
	lockReason: "module_not_open" as const,
	unlockAt,
});

import { enrollments } from "@/modules/enrollments/enrollment.model";
import { courseEnrollmentCount } from "@/modules/enrollments/enrollment-count";
import {
	decorateLessonsWithSessions,
	type LessonMeetingInput,
	LiveSessionService,
	toLiveSessionFields,
} from "@/modules/live";
import { users } from "@/modules/user/user.model";
import { user_roles } from "@/modules/user/user-role.model";
import { MeetingSchedulerService } from "@/services/meeting-scheduler.service";
import { PaginationService } from "@/services/pagination.service";
import { serviceLogger } from "@/utils";
import {
	CourseMessages,
	LessonMessages,
	ModuleMessages,
} from "./course.message";
import type { NewCourse, NewLesson, NewModule } from "./course.model";
import { courses, lessons, modules } from "./course.model";
import {
	CourseRepository,
	LessonRepository,
	ModuleRepository,
} from "./course.repository";
import { createCourseFormSchema, updateCourseSchema } from "./course.schema";

/* @info - A lesson save carries meeting fields that are stored on the lesson's
 * live session, not on the lesson (migration 0028 dropped the lessons columns), so
 * they are split off before the lesson insert/update. scheduledAt arrives as an ISO
 * string and needs a Date. */
const splitLessonMeeting = <T extends Record<string, any>>(
	data: T,
): {
	lessonData: Omit<T, keyof LessonMeetingInput>;
	meeting: LessonMeetingInput;
} => {
	const {
		meetingType,
		meetingUrl,
		scheduledAt,
		durationMinutes,
		...lessonData
	} = data;
	return {
		lessonData: lessonData as Omit<T, keyof LessonMeetingInput>,
		meeting: {
			meetingType,
			meetingUrl,
			scheduledAt:
				typeof scheduledAt === "string"
					? new Date(scheduledAt)
					: (scheduledAt ?? undefined),
			durationMinutes,
		},
	};
};

/** @info - Provider meeting times arrive as strings; an unparseable one is ignored. */
const parseMeetingDate = (value?: string): Date | undefined => {
	if (!value) return undefined;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * @info - The reorder list must be exactly the parent's children: no missing id, no
 * extra id, no duplicate. Lengths are compared first, because a duplicate appended to the
 * end leaves both the length and the set size equal to the current ones. Equal lengths plus
 * containment of every current id means the two are the same multiset: a duplicate in the
 * requested list would leave no slot for one of the current ids.
 */
function assertSameIdSet(
	current: number[],
	requested: number[],
	message: string,
): void {
	if (requested.length !== current.length) throwBadRequestError(message);
	const currentSet = new Set(current);
	const requestedSet = new Set(requested);
	for (const id of currentSet) {
		if (!requestedSet.has(id)) throwBadRequestError(message);
	}
}

export class CourseService {
	private static instance: CourseService;

	/* @info - The delete guard's database reads, kept on the instance so the
	 * ownership unit tests (stubbed repositories, no database) can replace them.
	 * The real counts are covered by tests/lesson-delete-guard.test.ts. */
	lessonWork = { lessonStudentWork, moduleLessonRows };
	private coursesRepo: CourseRepository;
	private modulesRepo: ModuleRepository;
	private lessonsRepo: LessonRepository;

	/** @info - Services */
	private paginationService: PaginationService<typeof courses>;
	private liveSessions = LiveSessionService.getInstance();

	/** @info - Utilities */
	private readonly log = serviceLogger("Course");

	static getInstance(): CourseService {
		if (!this.instance) this.instance = new CourseService();
		return this.instance;
	}

	private constructor() {
		this.coursesRepo = CourseRepository.getInstance();
		this.modulesRepo = ModuleRepository.getInstance();
		this.lessonsRepo = LessonRepository.getInstance();
		this.paginationService = new PaginationService(courses);
	}

	/* Courses */

	/** @info - Any course mutation requires the owning instructor or a
	 * platform admin (mirrors community.service assertOwnerOrAdmin). */
	private isOwnerOrAdmin = (
		course: { instructorId: number },
		authData?: IAuthData,
	): boolean => {
		const isOwner = Number(course.instructorId) === Number(authData?.id);
		const isAdmin =
			Array.isArray(authData?.roles) &&
			(authData as any).roles.includes("admin");
		return isOwner || isAdmin;
	};

	private assertCourseOwner = (
		course: { instructorId: number },
		authData?: IAuthData,
	) => {
		if (!this.isOwnerOrAdmin(course, authData)) {
			throwForbiddenError("You don't have permission to modify this course.");
		}
	};

	/**
	 * @info - The course leaderboard: enrolled students ordered by their average
	 *         score across the course's assessments.
	 *
	 * Assessments only. A quiz can be retaken — `quiz_attempts` holds one upserted
	 * row per question — so a board built on quizzes would move a student's rank
	 * backwards for a retake they chose to take. An assessment happens once, which
	 * is what makes its score a rankable fact.
	 *
	 * In scope: published assessments (not drafts) that have at least one authored
	 * question. A question-less assessment can never be taken, so requiring one
	 * would make the board unreachable for everyone.
	 *
	 * The query gathers plain data and `rankLeaderboard` decides the order, so
	 * none of the ranking rules live in SQL. It also only returns CLOSED sessions
	 * (submitted, or past the deadline): autosave writes real `quiz_attempts` rows
	 * while a student is still answering, so an open attempt must not be graded
	 * into a rank.
	 *
	 * The module view (D1) is the same board narrowed to one module and comes back in
	 * the same response as `modules`. One widened query reads every assessment lesson of
	 * the course with its module and its authored-question count, so the "has questions"
	 * flag and the number a session is scored out of are the same read, and the in-scope
	 * rule below is exactly the old predicate computed in memory (D10). Draft lessons are
	 * read too, because a module whose only assessment is a draft still needs a card.
	 */
	leaderboard = async (authData: IAuthData, courseId: number) => {
		await this.assertOwnedCourse(courseId, authData);
		const db = getDb();
		const id = Number(courseId);

		const lessonRows = await db.execute(sql`
			SELECT l.id AS lesson_id, l.title AS lesson_title, l.status AS lesson_status,
				l.sort_order AS lesson_sort_order,
				m.id AS module_id, m.title AS module_title, m.sort_order AS module_sort_order,
				count(q.id)::int AS question_count
			FROM lessons l
			JOIN modules m ON m.id = l.module_id
			LEFT JOIN quiz_questions q ON q.lesson_id = l.id
			WHERE m.course_id = ${id}
				AND l.type = 'assessment'
			GROUP BY l.id, l.title, l.status, l.sort_order,
				m.id, m.title, m.sort_order
			ORDER BY m.sort_order, m.id, l.sort_order, l.id
		`);
		const lessons = (lessonRows.rows as any[]).map((row) => ({
			lessonId: Number(row.lesson_id),
			title: row.lesson_title as string | null,
			status: row.lesson_status as string,
			sortOrder: Number(row.lesson_sort_order),
			moduleId: Number(row.module_id),
			moduleTitle: row.module_title as string,
			moduleSortOrder: Number(row.module_sort_order),
			questionCount: Number(row.question_count),
		}));

		/* @info - The old predicate, in memory: published and it has a question. A
		 * question-less assessment can never be taken, so requiring one would make the
		 * board unreachable for everyone. The course-level list keeps its long-standing
		 * order (lesson sort order, then lesson id), which is not the module-major order
		 * the cards use. */
		const assessments = lessons
			.filter((lesson) => lesson.status !== "draft" && lesson.questionCount > 0)
			.sort((a, b) => a.sortOrder - b.sortOrder || a.lessonId - b.lessonId)
			.map((lesson) => ({ lessonId: lesson.lessonId, title: lesson.title }));
		const totals = new Map(lessons.map((l) => [l.lessonId, l.questionCount]));

		/* @info - D3/D4: a module gets a card when it holds at least one assessment lesson
		 * of any status, ordered by the module's sort_order then its id. Duplicate sort
		 * orders are legal (0 is the column default), so the id decides the tie. */
		const moduleCards: Array<{
			moduleId: number;
			title: string;
			sortOrder: number;
			lessonIds: Set<number>;
		}> = [];
		const cardByModule = new Map<number, (typeof moduleCards)[number]>();
		for (const lesson of lessons) {
			let card = cardByModule.get(lesson.moduleId);
			if (!card) {
				card = {
					moduleId: lesson.moduleId,
					title: lesson.moduleTitle,
					sortOrder: lesson.moduleSortOrder,
					lessonIds: new Set<number>(),
				};
				cardByModule.set(lesson.moduleId, card);
				moduleCards.push(card);
			}
			card.lessonIds.add(lesson.lessonId);
		}
		moduleCards.sort(
			(a, b) => a.sortOrder - b.sortOrder || a.moduleId - b.moduleId,
		);

		/* @info - One builder for both paths, so an empty scope and a full one cannot
		 * disagree about a card's shape. `rankLeaderboard` already answers empty lists for
		 * an empty assessment list, which is the draft-only module's case. */
		const withModuleBoards = (
			forStudents: LeaderboardStudent[],
		): LeaderboardModule[] =>
			moduleCards.map((card) => {
				const cardAssessments = assessments.filter((assessment) =>
					card.lessonIds.has(assessment.lessonId),
				);
				return {
					moduleId: card.moduleId,
					title: card.title,
					assessments: cardAssessments,
					...rankLeaderboard({
						assessments: cardAssessments,
						students: forStudents,
					}),
				};
			});

		if (assessments.length === 0) {
			/* @info - No assessments in scope is not an error: the tab has an empty
			 * state and the response says so in the same shape, cards included (D11). No
			 * students are read here, and every card is empty by definition. */
			return {
				assessments: [],
				rows: [],
				unranked: [],
				modules: withModuleBoards([]),
			};
		}

		const enrollmentRows = await db.execute(sql`
			SELECT u.id AS user_id, u.first_name, u.last_name
			FROM enrollments e
			JOIN users u ON u.id = e.user_id
			WHERE e.course_id = ${id}
			ORDER BY u.id
		`);

		const sessionRows = await db.execute(sql`
			SELECT s.user_id, s.lesson_id, s.started_at, s.submitted_at,
				CASE
					WHEN l.time_limit_minutes IS NULL THEN NULL
					ELSE s.started_at + (l.time_limit_minutes * interval '1 minute')
				END AS deadline,
				/* @info - An expired attempt is graded on what was autosaved (D9), and
				 * nothing guarantees somebody has asked before the board does: the
				 * student's own attempts view is where that grading normally happens, so
				 * a session nobody has opened still carries is_correct = false on rows
				 * that are right. The comparison is that same rule, applied here, and it
				 * cannot drift from the stored verdict because the question lock (D24)
				 * refuses to change a question once any session exists. */
				COALESCE(
					SUM(
						CASE
							WHEN qa.is_correct
								OR qa.selected_answer = q.correct_answer
							THEN 1 ELSE 0
						END
					),
					0
				)::int AS correct
			FROM assessment_sessions s
			JOIN lessons l ON l.id = s.lesson_id
			JOIN modules m ON m.id = l.module_id
			LEFT JOIN quiz_attempts qa
				ON qa.user_id = s.user_id AND qa.lesson_id = s.lesson_id
			LEFT JOIN quiz_questions q ON q.id = qa.question_id
			WHERE m.course_id = ${id}
				AND (
					s.submitted_at IS NOT NULL
					OR (
						l.time_limit_minutes IS NOT NULL
						AND now() > s.started_at + (l.time_limit_minutes * interval '1 minute')
					)
				)
			GROUP BY s.user_id, s.lesson_id, s.started_at, s.submitted_at,
				l.time_limit_minutes
		`);

		const sessionsByStudent = new Map<number, LeaderboardSession[]>();
		for (const row of sessionRows.rows as any[]) {
			const userId = Number(row.user_id);
			const list = sessionsByStudent.get(userId) ?? [];
			list.push({
				lessonId: Number(row.lesson_id),
				correct: Number(row.correct),
				total: totals.get(Number(row.lesson_id)) ?? 0,
				startedAt: row.started_at ? new Date(row.started_at) : null,
				submittedAt: row.submitted_at ? new Date(row.submitted_at) : null,
				deadline: row.deadline ? new Date(row.deadline) : null,
			});
			sessionsByStudent.set(userId, list);
		}

		/* @info - `firstName` plus the last initial, the same as the grading tab. */
		const students: LeaderboardStudent[] = (enrollmentRows.rows as any[]).map(
			(row) => ({
				userId: Number(row.user_id),
				name: `${row.first_name} ${String(row.last_name ?? "")
					.charAt(0)
					.toUpperCase()}.`.trim(),
				sessions: sessionsByStudent.get(Number(row.user_id)) ?? [],
			}),
		);

		return {
			assessments,
			...rankLeaderboard({ assessments, students }),
			modules: withModuleBoards(students),
		};
	};

	/**
	 * @info - The leaderboard as a CSV (course, or one module when `moduleId` is given).
	 * Built from `leaderboard()` so the file can never disagree with the screen;
	 * emails are read here because the screen's rows carry only a short name.
	 */
	leaderboardCsv = async (
		authData: IAuthData,
		courseId: number,
		moduleId?: number,
	) => {
		const course = await this.assertOwnedCourse(courseId, authData);
		const full = await this.leaderboard(authData, courseId);
		let board: { rows: any[]; unranked: any[] } = full;
		if (moduleId !== undefined) {
			const card = full.modules.find((m) => m.moduleId === moduleId);
			if (!card) return throwNotFoundError(ModuleMessages.NOT_FOUND) as never;
			board = card;
		}
		const ids = [...board.rows, ...board.unranked].map(
			(r) => r.userId as number,
		);
		if (ids.length > 10_000)
			throwBadRequestError(CourseMessages.LEADERBOARD_TOO_MANY);
		const emailRows = ids.length
			? await getDb()
					.select({ id: users.id, email: users.email })
					.from(users)
					.where(inArray(users.id, ids))
			: [];
		return {
			csv: leaderboardToCsv(
				board as any,
				new Map(emailRows.map((u) => [u.id, u.email as string])),
			),
			fileName: exportFileName(
				(course as { title?: string }).title ?? "course",
				"leaderboard",
			),
		};
	};

	/** @info - Resolves a course and asserts the caller may mutate it. */
	private assertOwnedCourse = async (courseId: number, authData: IAuthData) => {
		const course = await this.coursesRepo.findById(Number(courseId));
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);
		this.assertCourseOwner(course as any, authData);
		return course as any;
	};

	/** @info - Resolves a module's owning course and asserts the caller may
	 * mutate anything under it. */
	private assertOwnedModuleCourse = async (
		mod: { courseId: number | null },
		authData: IAuthData,
	) => {
		const courseId = mod.courseId;
		if (courseId == null) throwNotFoundError(ModuleMessages.NOT_FOUND);
		return this.assertOwnedCourse(courseId as number, authData);
	};

	/**
	 * @info - The columns a PATCH may write. Deliberately a whitelist rather than
	 * a spread.
	 *
	 * `updateModuleSchema` and `updateLessonSchema` are `.partial()` copies of the
	 * create schemas, which is the contract that says a module cannot change course
	 * and a lesson cannot change module. They are not enough on their own: the
	 * controllers read `await c.req.json()` (the raw body), not
	 * `c.req.valid("json")`, so the schemas never see the smuggled key. The
	 * ownership assert only covers the parent the row is LEAVING, so without this
	 * list `{"courseId": X}` moved a module into another instructor's course and
	 * `{"moduleId": X}` did the same for a lesson.
	 *
	 * LESSON_EDITABLE is wider than `createLessonSchema` on purpose: the frontend's
	 * `UpdateLessonInput` sends `status` (the draft/live toggle), `attachmentUrl`
	 * and `settings`, and today they survive only because of the same raw-body
	 * read. Whitelisting to the schema would break all three.
	 */
	private static readonly MODULE_EDITABLE = [
		"title",
		"description",
		"sortOrder",
		"unlockAt",
	] as const;

	private static readonly LESSON_EDITABLE = [
		"title",
		"description",
		"type",
		"duration",
		"sortOrder",
		"freePreview",
		"randomizeQuestions",
		"status",
		"videoUrl",
		"pdfUrl",
		"pptxUrl",
		"meetingType",
		"meetingUrl",
		"scheduledAt",
		"durationMinutes",
		"attachmentUrl",
		"driveUrl",
		"settings",
		/* @info - The assessment attempt window. Only meaningful for an assessment
		 * lesson, and read only there; harmless on the others because nothing reads
		 * it. It has to be listed here or the whitelist silently drops it, which is
		 * exactly what the raw-body fix exists to prevent. */
		"timeLimitMinutes",
	] as const;

	/** @info - Copies only the named keys that were actually sent, so a PATCH stays
	 * a patch: absent keys are never written back as undefined. */
	private pickEditable = <T extends object>(
		data: T,
		fields: readonly string[],
	): Partial<T> => {
		const picked: Record<string, unknown> = {};
		for (const field of fields) {
			if ((data as any)[field] !== undefined) {
				picked[field] = (data as any)[field];
			}
		}
		return picked as Partial<T>;
	};

	/** @info - Is the requester enrolled in this course? */
	private _isEnrolled = async (courseId: number, userId: number) => {
		const db = getDb();
		const [enr] = await db
			.select({ id: enrollments.id })
			.from(enrollments)
			.where(
				and(eq(enrollments.courseId, courseId), eq(enrollments.userId, userId)),
			)
			.limit(1);
		return !!enr;
	};

	/** @info - Read-gate predicate: published OR enrolled OR owner/admin. */
	private _canReadCourse = async (
		course: { id: number; instructorId: number; status: string },
		authData?: IAuthData,
	): Promise<boolean> => {
		if (course.status === "published") return true;
		const isOwner = Number(course.instructorId) === Number(authData?.id);
		const isAdmin =
			Array.isArray(authData?.roles) &&
			(authData as any).roles.includes("admin");
		if (isOwner || isAdmin) return true;
		if (authData?.id) {
			return this._isEnrolled(course.id, Number(authData.id));
		}
		return false;
	};

	createCourse = async (authData: IAuthData, data: NewCourse) => {
		/* @info - Allowlist: createCourseFormSchema is the create contract. The
		 * controller used to spread the raw form into the insert, so any key
		 * matching a column name (status, instructorId, enrollmentCount, …) was
		 * written — the same mass-assignment class the PATCH allowlist closed.
		 * instructorId and slug are assigned here, never taken from the payload. */
		const parsed = createCourseFormSchema.safeParse(data);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			throwBadRequestError(issue?.message ?? "Invalid course payload.");
		}
		const allowed = parsed.data as Record<string, any>;

		/* @info - Publish target: the create contract declares communityId, but the
		 * form alone cannot prove the author may publish into that community — the
		 * create UI only ever offers scope=mine. Enforce the same rule here so the
		 * API cannot be handed a community the author has no standing in. */
		await assertPublishTarget(authData, Number(allowed.communityId));

		const slug = await this._uniqueCourseSlug(allowed.title, authData.id);

		return withTransaction(async (tx) => {
			const courseRepo = new RelationalRepository(courses, tx);
			const course = await courseRepo.create({
				...allowed,
				slug,
				instructorId: authData.id,
			} as any);

			// Bump community course count
			await tx
				.update(communities)
				.set({ courseCount: sql`${communities.courseCount} + 1` })
				.where(eq(communities.id, allowed.communityId!));

			return course;
		});
	};

	getCourse = async (idOrSlug: number | string, authData?: IAuthData) => {
		const db = getDb();
		const isNumericId =
			typeof idOrSlug === "number" || /^\d+$/.test(String(idOrSlug));

		let course: any = null;
		if (isNumericId) {
			const [result] = await db
				.select()
				.from(courses)
				.where(and(eq(courses.id, Number(idOrSlug)), isNull(courses.deletedAt)))
				.limit(1);
			course = result ?? null;
		} else {
			const [result] = await db
				.select()
				.from(courses)
				.where(
					and(eq(courses.slug, String(idOrSlug)), isNull(courses.deletedAt)),
				)
				.limit(1);
			course = result ?? null;
		}

		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);

		/* @info - Read gate: content is visible only to published courses,
		 * enrolled students, the owning instructor, or admins. Everyone else
		 * (authenticated strangers) gets a landing payload without content. */
		const canRead = await this._canReadCourse(course, authData);

		/* @info - Instructor profile for the detail page (name + avatar + bio + headline) */
		const [instructorUser] = await db
			.select({
				firstName: users.firstName,
				lastName: users.lastName,
				avatarUrl: users.avatarUrl,
				bio: users.bio,
				title: users.title,
			})
			.from(users)
			.where(eq(users.id, course!.instructorId))
			.limit(1);
		const instructor = instructorUser
			? {
					id: course!.instructorId,
					name: `${instructorUser.firstName ?? ""} ${instructorUser.lastName ?? ""}`.trim(),
					avatarUrl: instructorUser.avatarUrl
						? withPresignedUrl(
								{ avatar: instructorUser.avatarUrl } as any,
								"avatar",
							).avatar
						: null,
					bio: instructorUser.bio?.trim() || null,
					title: instructorUser.title?.trim() || null,
				}
			: null;

		if (!canRead) {
			/* @info - Landing payload: hero fields only. No description, price,
			 * status, community, or enrollment data leaks to strangers. */
			return withPresignedUrl(
				{
					id: course!.id,
					title: course!.title,
					subtitle: course!.subtitle ?? null,
					coverImageUrl: course!.coverImageUrl ?? null,
					instructor,
					access: "landing",
				},
				"coverImageUrl",
			);
		}

		/* @info - Full payload (published OR enrolled OR owner/admin). Include
		 * the community so the UI can label + gate private courses. */
		const enriched = {
			...course,
			instructor,
			access: "full",
		} as Record<string, unknown>;
		if (course!.communityId != null) {
			const [comm] = await db
				.select({ name: communities.name, slug: communities.slug })
				.from(communities)
				.where(eq(communities.id, course!.communityId))
				.limit(1);
			enriched.communityName = comm?.name ?? null;
			enriched.communitySlug = comm?.slug ?? null;
		}
		return withPresignedUrl(enriched, "coverImageUrl");
	};

	/**
	 * @info - A card names the teacher and the community. Both come from two batched
	 * lookups per page rather than a join per row or a request per tile, so a page of
	 * twenty courses costs the same two extra queries as a page of one.
	 */
	private attachNames = async <
		T extends { instructorId?: any; communityId?: any },
	>(
		rows: T[],
	) => {
		const instructorIds = [
			...new Set(
				rows.map((r) => Number(r.instructorId)).filter(Number.isFinite),
			),
		];
		const communityIds = [
			...new Set(
				rows.map((r) => Number(r.communityId)).filter(Number.isFinite),
			),
		];

		const [people, places] = await Promise.all([
			instructorIds.length
				? getDb()
						.select({
							id: users.id,
							firstName: users.firstName,
							lastName: users.lastName,
						})
						.from(users)
						.where(inArray(users.id, instructorIds))
				: Promise.resolve([] as any[]),
			communityIds.length
				? getDb()
						.select({ id: communities.id, name: communities.name })
						.from(communities)
						.where(inArray(communities.id, communityIds))
				: Promise.resolve([] as any[]),
		]);

		const nameById = new Map(
			people.map((p: any) => [
				Number(p.id),
				`${p.firstName ?? ""} ${p.lastName ?? ""}`.trim(),
			]),
		);
		const communityById = new Map(
			places.map((c: any) => [Number(c.id), c.name ?? null]),
		);

		return rows.map((row) => ({
			...row,
			instructorName: nameById.get(Number(row.instructorId)) || null,
			communityName:
				row.communityId == null
					? null
					: (communityById.get(Number(row.communityId)) ?? null),
		}));
	};

	listCourses = async (params?: {
		page?: number;
		limit?: number;
		communityId?: number;
		includeDrafts?: boolean;
		authData?: IAuthData | null;
	}) => {
		const conditions: any[] = [isNull(courses.deletedAt)];

		/* @info - Drafts are visible ONLY to the community owner/platform admin
		 * inside a community-scoped listing (their community Courses tab).
		 * Everyone else (and every unscoped/Explore listing) sees published
		 * courses only. */
		let showUnpublished = false;
		if (params?.includeDrafts && params?.communityId && params?.authData) {
			const [communityRow] = await getDb()
				.select({ ownerId: communities.ownerId })
				.from(communities)
				.where(eq(communities.id, params.communityId))
				.limit(1);
			showUnpublished =
				!!communityRow &&
				(communityRow.ownerId === params.authData.id ||
					params.authData.roles?.includes(UserRole.ADMIN));
		}
		if (!showUnpublished) {
			conditions.push(eq(courses.status, "published"));
		}

		if (params?.communityId) {
			conditions.push(eq(courses.communityId, params.communityId));
		} else {
			// Only show public courses in Explore / general listing
			conditions.push(eq(courses.visibility, "public"));
		}

		const result = await this.paginationService.paginate({
			page: params?.page ?? 1,
			limit: params?.limit ?? 20,
			where: and(...conditions),
		});

		const named = await this.attachNames(result.data);

		return {
			...result,
			data: named.map((c) => withPresignedUrl(c, "coverImageUrl")),
		};
	};

	/** @info Returns courses the authenticated user is enrolled in */
	/** @info - Returns courses for the authenticated user:
	 *          instructor → courses they created; student → courses they enrolled in */
	listMine = async (authData: IAuthData, deleted = false) => {
		const db = getDb();

		const selectFields = {
			id: courses.id,
			instructorId: courses.instructorId,
			communityId: courses.communityId,
			title: courses.title,
			slug: courses.slug,
			subtitle: courses.subtitle,
			description: courses.description,
			category: courses.category,
			difficulty: courses.difficulty,
			visibility: courses.visibility,
			price: courses.price,
			isFree: courses.isFree,
			monthlyPrice: courses.monthlyPrice,
			coverImageUrl: courses.coverImageUrl,
			sequentialAccess: courses.sequentialAccess,
			dripContent: courses.dripContent,
			allowComments: courses.allowComments,
			allowDownloads: courses.allowDownloads,
			offerCertificate: courses.offerCertificate,
			minCompletionPercent: courses.minCompletionPercent,
			minQuizScorePercent: courses.minQuizScorePercent,
			status: courses.status,
			/* @info - Derived, never read from the dead courses.enrollment_count column. */
			enrollmentCount: courseEnrollmentCount(),
			deletedAt: courses.deletedAt,
			createdAt: courses.createdAt,
			updatedAt: courses.updatedAt,
		};

		/* Roles may be missing OR stale-empty from authData (e.g. after OAuth
		 * signup the session cached roles: [] before the user picked a role) —
		 * query DB whenever the cache cannot prove an instructor */
		let roles = authData.roles as string[] | undefined;
		if (!Array.isArray(roles) || roles.length === 0) {
			const roleRows = await db
				.select({ role: user_roles.role })
				.from(user_roles)
				.where(eq(user_roles.userId, authData.id));
			roles = roleRows.map((r) => r.role);
		}
		const isInstructor = roles.includes(UserRole.INSTRUCTOR);

		let rows: any[];
		if (isInstructor) {
			/* Instructor: courses they created (deleted=true → trash view) */
			const deletedFilter = deleted
				? isNotNull(courses.deletedAt)
				: isNull(courses.deletedAt);
			rows = await db
				.select(selectFields)
				.from(courses)
				.where(and(eq(courses.instructorId, authData.id), deletedFilter))
				.orderBy(desc(courses.updatedAt));
		} else {
			/* Student: enrolled courses (trash is owner-only — always live rows) */
			if (deleted) return [];
			rows = await db
				.select(selectFields)
				.from(courses)
				.innerJoin(enrollments, eq(courses.id, enrollments.courseId))
				.where(
					and(eq(enrollments.userId, authData.id), isNull(courses.deletedAt)),
				)
				.orderBy(desc(courses.updatedAt));
		}

		const named = await this.attachNames(rows);
		return named.map((c: any) => withPresignedUrl(c, "coverImageUrl"));
	};

	updateCourse = async (
		authData: IAuthData,
		id: number,
		data: Partial<NewCourse>,
	) => {
		const course = await this.coursesRepo.findById(id, {
			includeDeleted: true,
		});
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);

		/* @info - Soft-deleted rows must be restored before any edit. Owners/
		 * admins get a 400 for ANY payload (not just status changes);
		 * non-owners get 404 so the existence of deleted courses is never
		 * disclosed. The normal non-deleted non-owner path keeps its 403. */
		if ((course as any).deletedAt) {
			if (!this.isOwnerOrAdmin(course as any, authData)) {
				throwNotFoundError(CourseMessages.NOT_FOUND);
			}
			throwBadRequestError("Restore this course before changing its status.");
		}

		this.assertCourseOwner(course as any, authData);

		// Coerce FormData string values to proper types
		const coerced: Record<string, any> = { ...data };
		if (typeof coerced.price === "string")
			coerced.price = Number(coerced.price);
		if (typeof coerced.isFree === "string")
			coerced.isFree = coerced.isFree === "true";
		if (typeof coerced.sequentialAccess === "string")
			coerced.sequentialAccess = coerced.sequentialAccess === "true";
		if (typeof coerced.dripContent === "string")
			coerced.dripContent = coerced.dripContent === "true";
		if (typeof coerced.allowComments === "string")
			coerced.allowComments = coerced.allowComments === "true";
		if (typeof coerced.allowDownloads === "string")
			coerced.allowDownloads = coerced.allowDownloads === "true";
		if (typeof coerced.offerCertificate === "string")
			coerced.offerCertificate = coerced.offerCertificate === "true";
		if (typeof coerced.minCompletionPercent === "string")
			coerced.minCompletionPercent = Number(coerced.minCompletionPercent);
		if (typeof coerced.minQuizScorePercent === "string")
			coerced.minQuizScorePercent = Number(coerced.minQuizScorePercent);
		if (typeof coerced.minAttendancePercent === "string")
			coerced.minAttendancePercent = Number(coerced.minAttendancePercent);
		if (typeof coerced.monthlyPrice === "string")
			coerced.monthlyPrice =
				coerced.monthlyPrice === "" ? null : Number(coerced.monthlyPrice);
		if (coerced.price === "") coerced.price = 0;

		/* @info - Allowlist: only whitelisted fields reach the DB. deletedAt /
		 * instructorId / communityId / id are stripped by the schema, closing
		 * the previous mass-assignment hole. */
		const parsed = updateCourseSchema.safeParse(coerced);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			throwBadRequestError(issue?.message ?? "Invalid course update payload.");
		}
		const allowed = parsed.data as Record<string, any>;

		/* @info - Status transition matrix (owner/admin already asserted; the
		 * deletedAt case threw above, before any payload was parsed). */
		if (allowed.status !== undefined) {
			const from = (course as any).status;
			const to = allowed.status;
			if (from === "archived" && to === "published") {
				throwBadRequestError(
					"Republish from Drafts: unarchive first, then publish.",
				);
			}
			if (to === "archived" && from === "published") {
				this.log.info(`Course ${id} archived`);
			}
			if (to === "draft" && from === "archived") {
				this.log.info(`Course ${id} unarchived to draft`);
			}
		}

		const updated = await this.coursesRepo.update(id, allowed as any);
		if (!updated) throwNotFoundError(CourseMessages.NOT_FOUND);

		return withPresignedUrl(updated!, "coverImageUrl");
	};

	/**
	 * @info - Moves a course to another community. This is a dedicated endpoint
	 * because `updateCourseSchema` strips communityId on purpose (the
	 * mass-assignment hole), and it changes exactly that one column: instructor,
	 * status, curriculum and enrolments are untouched, so a move re-labels where
	 * the course is discovered without touching anyone's access to it.
	 */
	moveCourseCommunity = async (
		authData: IAuthData,
		courseId: number,
		communityId: number,
	) => {
		/* @info - assertOwnedCourse is the takeover guard: 404 for an unknown or
		 * soft-deleted course, and 403 for anyone who does not own it — which
		 * includes an admin of the community the course is leaving. */
		const course = (await this.assertOwnedCourse(
			Number(courseId),
			authData,
		)) as { id: number; communityId: number | null; instructorId: number };

		/* @info - The target must be a community the caller may publish into (the
		 * same rule the create path and the scope=mine list use). Validation of the id
		 * itself lives in that assertion. */
		await assertPublishTarget(authData, Number(communityId));

		const targetCommunityId = Number(communityId);
		const fromCommunityId =
			course.communityId == null ? null : Number(course.communityId);

		/* @info - Idempotent: the course already lives there, so the response is
		 * the unchanged course and nothing is written. */
		if (fromCommunityId === targetCommunityId) {
			return withPresignedUrl(course as any, "coverImageUrl");
		}

		await withTransaction(async (tx) => {
			await tx
				.update(courses)
				.set({ communityId: targetCommunityId } as any)
				.where(eq(courses.id, Number(courseId)));

			/* @info - communities.course_count is displayed on the community pages,
			 * so it has to follow the move or both communities report a wrong total.
			 * The decrement is floored at 0 exactly like deleteCourse's. */
			if (fromCommunityId != null) {
				await tx
					.update(communities)
					.set({
						courseCount: sql`GREATEST(${communities.courseCount} - 1, 0)`,
					})
					.where(eq(communities.id, fromCommunityId));
			}
			await tx
				.update(communities)
				.set({ courseCount: sql`${communities.courseCount} + 1` })
				.where(eq(communities.id, targetCommunityId));
		});

		const updated = await this.coursesRepo.findById(Number(courseId));
		if (!updated) throwNotFoundError(CourseMessages.NOT_FOUND);

		this.log.info(
			`Course ${courseId} moved from community ${fromCommunityId} to ${targetCommunityId}`,
		);
		return withPresignedUrl(updated!, "coverImageUrl");
	};

	deleteCourse = async (authData: IAuthData, id: number): Promise<void> => {
		// Fetch first to get communityId before soft-delete hides it
		const course = await this.coursesRepo.findById(id);
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);
		this.assertCourseOwner(course as any, authData);

		await this.coursesRepo.softDelete(id);

		// Decrement community course count (floor at 0)
		const db = getDb();
		await db
			.update(communities)
			.set({ courseCount: sql`GREATEST(${communities.courseCount} - 1, 0)` })
			.where(eq(communities.id, course!.communityId));

		this.log.info(`Course ${id} soft-deleted`);
	};

	restoreCourse = async (authData: IAuthData, id: number) => {
		const course = await this.coursesRepo.findById(id, {
			includeDeleted: true,
		});
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);
		this.assertCourseOwner(course as any, authData);

		/* @info - Restore ALWAYS lands in draft, regardless of the status the
		 * course was frozen at when deleted. Re-publish is a separate click. */
		const updated = await this.coursesRepo.update(
			id,
			{ deletedAt: null, status: "draft" } as any,
			{ includeDeleted: true },
		);
		if (!updated) throwNotFoundError(CourseMessages.NOT_FOUND);

		/* @info - Symmetric with delete's decrement: a restored row re-enters
		 * the non-deleted set. */
		const db = getDb();
		await db
			.update(communities)
			.set({ courseCount: sql`${communities.courseCount} + 1` })
			.where(eq(communities.id, course!.communityId));

		this.log.info(`Course ${id} restored to draft`);
		return withPresignedUrl(updated!, "coverImageUrl");
	};

	private _slugify = (title: string, instructorId: number): string => {
		const base = title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "");
		const suffix = instructorId.toString(36).slice(-4);
		return `${base}-${suffix}`;
	};

	private _uniqueCourseSlug = async (
		title: string,
		instructorId: number,
	): Promise<string> => {
		const base = this._slugify(title, instructorId);

		/* Check if slug already exists */
		const db = getDb();
		const [existing] = await db
			.select({ id: courses.id })
			.from(courses)
			.where(eq(courses.slug, base))
			.limit(1);
		if (!existing) return base;

		/* Collision — append a random 4-char suffix until unique */
		for (let i = 0; i < 5; i++) {
			const rand = Math.random().toString(36).slice(2, 6);
			const candidate = `${base}-${rand}`;
			const [dup] = await db
				.select({ id: courses.id })
				.from(courses)
				.where(eq(courses.slug, candidate))
				.limit(1);
			if (!dup) return candidate;
		}

		/* Extremely unlikely — fallback to timestamp */
		return `${base}-${Date.now().toString(36)}`;
	};

	/* Modules */

	createModule = async (
		authData: IAuthData,
		courseId: number,
		data: NewModule,
	) => {
		await this.assertOwnedCourse(courseId, authData);
		/* @info - unlockAt arrives as a date string and the column is a timestamp, so it
		 * needs the same Lagos resolution the update path does. Left raw, Drizzle's
		 * timestamp encoder calls toISOString on a string, throws, and the caller is told
		 * the database failed when the request was really just malformed. */
		return this.modulesRepo.create({
			...data,
			courseId,
			...(data.unlockAt !== undefined
				? { unlockAt: unlockAtFrom(data.unlockAt as any) }
				: {}),
		} as any);
	};

	listModules = async (courseId: number, authData?: IAuthData) => {
		const db = getDb();
		const [course] = await db
			.select({
				id: courses.id,
				instructorId: courses.instructorId,
				status: courses.status,
			})
			.from(courses)
			.where(and(eq(courses.id, courseId), isNull(courses.deletedAt)))
			.limit(1);
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);

		/* @info - Read gate: strangers on draft/archived get no curriculum. */
		const canRead = await this._canReadCourse(course as any, authData);
		if (!canRead) return [];

		/* @info - Drip: each module reports when it opens and whether it is closed for this
		 * caller, so the sidebar can show the lock and its date. The owner and an admin are
		 * never locked out of their own course. */
		const canSeeDrafts = this.isOwnerOrAdmin(course as any, authData);
		const rows = await db
			.select()
			.from(modules)
			.where(eq(modules.courseId, courseId))
			.orderBy(asc(modules.sortOrder));

		return rows.map((mod: any) => ({
			...mod,
			locked: !canSeeDrafts && isModuleLocked(mod.unlockAt),
		}));
	};

	updateModule = async (
		authData: IAuthData,
		id: number,
		data: Partial<NewModule>,
	) => {
		const mod = await this.modulesRepo.findById(id);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);
		/* @info - The date is converted before the whitelist runs, so a bare date becomes the
		 *         instant first thing that morning in Lagos rather than in UTC. */
		const updated = await this.modulesRepo.update(
			id,
			this.pickEditable(
				{ ...data, unlockAt: unlockAtFrom(data.unlockAt as any) },
				CourseService.MODULE_EDITABLE,
			) as any,
		);
		return updated ?? throwNotFoundError(ModuleMessages.NOT_FOUND);
	};

	deleteModule = async (authData: IAuthData, id: number): Promise<void> => {
		const mod = await this.modulesRepo.findById(id);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);

		/* @info - The cascade takes every lesson, and each lesson takes its attempts,
		 * sessions, submissions and progress. Read which lesson holds the work so the
		 * refusal can name it; the sessions go with the module, so discard them first. */
		const moduleLessons = await this.lessonWork.moduleLessonRows(id);
		for (const lesson of moduleLessons) {
			const summary = studentWorkSummary(await lessonStudentWork([lesson.id]));
			if (summary) {
				throwConflictError(
					LessonMessages.LESSON_HAS_STUDENT_WORK(lesson.title, summary),
				);
			}
		}
		for (const lesson of moduleLessons) {
			if (lesson.sessionId) {
				await this.liveSessions.discardSession(lesson.sessionId);
			}
		}
		const deleted = await this.modulesRepo.softDelete(id);
		if (!deleted) throwNotFoundError(ModuleMessages.NOT_FOUND);
		this.log.info(`Module ${id} deleted`);
	};

	/* Lessons */

	/**
	 * @info - A google_drive lesson may be created as a draft without its link
	 * (the two-step add-lesson flow). Only an INVALID link is rejected; a
	 * missing link is fine and gets filled in from the editor drawer.
	 */
	private assertDriveLink(
		type: string | undefined,
		driveUrl: string | null | undefined,
	) {
		if (
			type === LessonType.GOOGLE_DRIVE &&
			driveUrl &&
			!isGoogleDriveLink(driveUrl)
		) {
			throwBadRequestError(
				"A valid Google Drive share link is required for Google Drive lessons.",
			);
		}
	}

	createLesson = async (
		authData: IAuthData,
		moduleId: number,
		data: NewLesson & LessonMeetingInput,
	) => {
		const mod = await this.modulesRepo.findById(moduleId);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);
		this.assertDriveLink(data.type, data.driveUrl);
		const { lessonData, meeting } = splitLessonMeeting(data);
		/* @info - Lesson text is also assignment instructions, and both render as HTML. The
		 * controller passes the raw body, so the schema transform never runs. */
		if (typeof lessonData.description === "string") {
			lessonData.description = sanitizeRichText(lessonData.description);
		}
		const lesson = await this.lessonsRepo.create({
			...lessonData,
			moduleId,
			/* @info - Last by default: the column default of 0 made every new lesson tie
			 * with the first one and render second. */
			sortOrder:
				lessonData.sortOrder ?? (await this.nextLessonSortOrder(moduleId)),
		} as any);
		/* @info - The meeting lives on the lesson's live session, not on the lesson */
		const session = await this.liveSessions.syncLessonMeeting(
			lesson.id,
			meeting,
		);
		/* @info - Publish immediately? Index it for the AI tutor */
		if (lesson.status === "published") {
			const { enqueueLessonForIndexing } = await import(
				"@/services/queues/lesson-chunk.queue.service"
			);
			await enqueueLessonForIndexing(lesson.id);
		}
		return { ...lesson, ...toLiveSessionFields(session) };
	};

	/** Highest `sort_order` in the module plus one; 0 for a module with no lessons. */
	private nextLessonSortOrder = async (moduleId: number) => {
		const siblings = await this.lessonsRepo.findMany(
			eq(lessons.moduleId, moduleId),
		);
		return (
			siblings.reduce(
				(next, lesson) => Math.max(next, Number(lesson.sortOrder)),
				-1,
			) + 1
		);
	};

	listLessons = async (moduleId: number, authData?: IAuthData) => {
		const db = getDb();
		const [mod] = await db
			.select({ courseId: modules.courseId, unlockAt: modules.unlockAt })
			.from(modules)
			.where(eq(modules.id, moduleId))
			.limit(1);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);

		const [course] = await db
			.select({
				id: courses.id,
				instructorId: courses.instructorId,
				status: courses.status,
			})
			.from(courses)
			.where(
				and(eq(courses.id, Number(mod!.courseId)), isNull(courses.deletedAt)),
			)
			.limit(1);
		if (!course) throwNotFoundError(CourseMessages.NOT_FOUND);

		/* @info - Read gate: strangers on draft/archived get no curriculum. */
		const canRead = await this._canReadCourse(course as any, authData);
		if (!canRead) return [];

		/* @info - A draft lesson is the instructor's work in progress, so only the
		 * course owner and admins get the whole tree: the curriculum builder and the
		 * preview need the unpublished rows, and nobody else has any business seeing
		 * them. Filtering the list is the rule for the collection; a lesson's own
		 * endpoints answer for themselves (see `getLessonQuestions`, which refuses an
		 * assessment whose attempt has not started). */
		const canSeeDrafts = this.isOwnerOrAdmin(course as any, authData);

		const rows = await db
			.select()
			.from(lessons)
			.where(
				canSeeDrafts
					? eq(lessons.moduleId, moduleId)
					: and(
							eq(lessons.moduleId, moduleId),
							eq(lessons.status, "published"),
						),
			)
			.orderBy(asc(lessons.sortOrder), asc(lessons.id));

		/* @info - Meeting fields on a lesson payload come from its session now */
		/* @info - Drip: a module that has not opened still lists its lessons, because the
		 * sidebar has to show what is coming and progress has to count it, but as stubs.
		 * The instructor and an admin answered `canSeeDrafts` above, so they get the
		 * lessons themselves. */
		if (!canSeeDrafts && isModuleLocked(mod!.unlockAt))
			return rows.map((lesson) => toLockedLessonStub(lesson, mod!.unlockAt));

		return decorateLessonsWithSessions(rows);
	};

	updateLesson = async (
		authData: IAuthData,
		id: number,
		data: Partial<NewLesson> & LessonMeetingInput,
	) => {
		const db = getDb();
		const [existing] = await db
			.select()
			.from(lessons)
			.where(eq(lessons.id, id))
			.limit(1);
		if (!existing) throwNotFoundError(LessonMessages.NOT_FOUND);
		const mod = await this.modulesRepo.findById(Number(existing!.moduleId));
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);
		const { lessonData, meeting } = splitLessonMeeting(
			this.pickEditable(data, CourseService.LESSON_EDITABLE) as any,
		);
		if (typeof lessonData.description === "string") {
			lessonData.description = sanitizeRichText(lessonData.description);
		}
		/* @info - One direction only. Turning a practice lesson into a one-attempt
		 * assessment after students have answered would grade their practice run as
		 * the single attempt, so it is refused. The way back is always allowed: it
		 * can only give students more tries. */
		const nextType = (lessonData as { type?: string | null }).type;
		if (nextType === "assessment" && existing!.type === "quiz") {
			const work = await lessonStudentWork([id]);
			if (work.attempts > 0 || work.sessions > 0) {
				throwConflictError(LessonMessages.TYPE_LOCKED_AFTER_ATTEMPTS);
			}
		}
		/* @info - validate the merged state so clearing a link is impossible without changing type */
		this.assertDriveLink(
			lessonData.type ?? existing!.type,
			lessonData.driveUrl ?? existing!.driveUrl,
		);
		const lessonFields = Object.keys(lessonData).length > 0 ? lessonData : null;
		/* @info - Meeting fields (schedule, url, kind, clearing) live on the session now, so a
		 * save that carries only those has no lesson columns to write: skip the row update
		 * instead of handing Postgres an empty SET ("No values to set" -> 500). */
		const lesson = lessonFields
			? await this.lessonsRepo.update(id, lessonFields as any)
			: existing;
		/* @info - Meeting edits (schedule, url, kind, clearing) land on the session;
		 * syncLessonMeeting also re-arms an ended session when it is rescheduled, which
		 * is what made a reschedule look like it never committed. */
		const session = await this.liveSessions.syncLessonMeeting(id, meeting);
		/* @info - A published lesson that was edited gets re-embedded so the
		 * tutor never serves stale content */
		const merged = { ...existing, ...lessonData };
		if (lessonFields && merged.status === "published") {
			const { enqueueLessonForIndexing } = await import(
				"@/services/queues/lesson-chunk.queue.service"
			);
			await enqueueLessonForIndexing(id);
		}
		const updated = lesson ?? throwNotFoundError(LessonMessages.NOT_FOUND);
		return { ...updated, ...toLiveSessionFields(session) };
	};

	deleteLesson = async (authData: IAuthData, id: number): Promise<void> => {
		const lesson = await this.lessonsRepo.findById(id);
		if (!lesson) throwNotFoundError(LessonMessages.NOT_FOUND);
		const mod = await this.modulesRepo.findById(
			Number((lesson as any).moduleId),
		);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);
		/* @info - Read the session link before the row goes: lessons have no
		 * deleted_at, so softDelete hard-deletes and the link goes with it. Without
		 * this the session row would keep rendering in the calendar and stay
		 * reachable at /live/s/<id> with its lesson gone. */
		const sessionId = ((lesson as any).liveSessionId as number | null) ?? null;
		const summary = studentWorkSummary(
			await this.lessonWork.lessonStudentWork([id]),
		);
		if (summary) throwConflictError(LessonMessages.HAS_STUDENT_WORK(summary));
		const deleted = await this.lessonsRepo.softDelete(id);
		if (!deleted) throwNotFoundError(LessonMessages.NOT_FOUND);
		if (sessionId) await this.liveSessions.discardSession(sessionId);
		this.log.info(`Lesson ${id} deleted`);
	};

	/* Live Class Meeting Generation */

	generateMeeting = async (
		authData: IAuthData,
		lessonId: number,
		options: {
			provider: "google" | "zoom";
			summary: string;
			description?: string;
			startTime: string;
			endTime: string;
			attendees?: Array<{ entityId: number; entityType: string }>;
			duration?: number;
			autoRecord?: boolean;
		},
	) => {
		const lesson = await this.lessonsRepo.findById(lessonId);
		if (!lesson) throwNotFoundError(LessonMessages.NOT_FOUND);
		const mod = await this.modulesRepo.findById(
			Number((lesson as any).moduleId),
		);
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);

		const scheduler = MeetingSchedulerService.getInstance();

		const result = await scheduler.scheduleMeeting({
			provider: options.provider,
			summary: options.summary,
			description: options.description,
			startTime: options.startTime,
			endTime: options.endTime,
			attendees: options.attendees?.map((a) => `${a.entityType}:${a.entityId}`),
			duration: options.duration,
			autoRecord: options.autoRecord,
		});

		/* @info - The generated link is an external meeting under the session model:
		 * the legacy lessons columns it used to write were dropped in migration 0028. */
		await this.liveSessions.syncLessonMeeting(lessonId, {
			meetingType: LessonMeetingType.EXTERNAL,
			meetingUrl: result.joinLink,
			scheduledAt: parseMeetingDate(options.startTime),
			durationMinutes: options.duration,
		});

		return result;
	};

	/* ---------------------------------------------------------------- */
	/*  Bulk reorder                                                    */
	/* ---------------------------------------------------------------- */

	/**
	 * @info - Writes 0..n-1 for a course's modules, in the order given.
	 *
	 * The parent row is locked BEFORE anything is read, and that single lock is
	 * what makes two reorders of the same list safe: they cannot take their locks
	 * in opposite orders, so the second blocks until the first commits instead of
	 * deadlocking (Postgres 40P01, which `_guard` would surface as a 500). The
	 * children are then read in id order under the same transaction, belt and
	 * braces on top of that. The write itself is literal, so nothing from the
	 * request can reach a column.
	 */
	reorderModules = async (
		authData: IAuthData,
		courseId: number,
		ids: number[],
	) => {
		await this.assertOwnedCourse(courseId, authData);

		await withTransaction(async (tx) => {
			const [parent] = await tx
				.select({ id: courses.id })
				.from(courses)
				.where(eq(courses.id, Number(courseId)))
				.for("update")
				.limit(1);
			if (!parent) throwNotFoundError(CourseMessages.NOT_FOUND);

			const current = await tx
				.select({ id: modules.id })
				.from(modules)
				.where(eq(modules.courseId, Number(courseId)))
				.orderBy(asc(modules.id))
				.for("update");

			assertSameIdSet(
				current.map((row) => Number(row.id)),
				ids,
				ModuleMessages.ORDER_MISMATCH,
			);

			const repo = new RelationalRepository(modules, tx);
			for (const [index, id] of ids.entries()) {
				const updated = await repo.update(id, { sortOrder: index });
				if (!updated) throwNotFoundError(ModuleMessages.NOT_FOUND);
			}
		});

		/* @info - Read back through the list method, so the response cannot drift from
		 * the shape GET /courses/:courseId/modules already promises. */
		return this.listModules(courseId, authData);
	};

	/** The same contract for a module's lessons. See `reorderModules` for the locks. */
	reorderLessons = async (
		authData: IAuthData,
		moduleId: number,
		ids: number[],
	) => {
		const mod = await this.modulesRepo.findById(Number(moduleId));
		if (!mod) throwNotFoundError(ModuleMessages.NOT_FOUND);
		await this.assertOwnedModuleCourse(mod as any, authData);

		await withTransaction(async (tx) => {
			const [parent] = await tx
				.select({ id: modules.id })
				.from(modules)
				.where(eq(modules.id, Number(moduleId)))
				.for("update")
				.limit(1);
			if (!parent) throwNotFoundError(ModuleMessages.NOT_FOUND);

			const current = await tx
				.select({ id: lessons.id })
				.from(lessons)
				.where(eq(lessons.moduleId, Number(moduleId)))
				.orderBy(asc(lessons.id))
				.for("update");

			assertSameIdSet(
				current.map((row) => Number(row.id)),
				ids,
				LessonMessages.ORDER_MISMATCH,
			);

			const repo = new RelationalRepository(lessons, tx);
			for (const [index, id] of ids.entries()) {
				const updated = await repo.update(id, { sortOrder: index });
				if (!updated) throwNotFoundError(LessonMessages.NOT_FOUND);
			}
		});

		return this.listLessons(moduleId, authData);
	};
}
