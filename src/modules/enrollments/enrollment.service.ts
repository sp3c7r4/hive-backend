import { and, count, eq, ne, sql } from "drizzle-orm";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { EmailJobNames, LessonStatus } from "@/enums";
import {
	type CertificateEligibilityResult,
	type CertificateQuizInput,
	evaluateCertificateEligibility,
} from "@/helpers/certificate-eligibility";
import {
	throwBadRequestError,
	throwForbiddenError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import {
	assessmentSessions,
	quizAttempts,
	quizQuestions,
} from "@/modules/assessments/assessment.model";
import { communities } from "@/modules/communities/community.model";
import { courses, lessons, modules } from "@/modules/courses/course.model";
import {
	assertLessonVisibleTo,
	isLessonVisibleTo,
} from "@/modules/courses/lesson-visibility";
import { payments } from "@/modules/payment/payment.model";
import { CertificateQueueService } from "@/services/queues/certificate.queue.service";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import { serviceLogger } from "@/utils";
import { EnrollmentMessages } from "./enrollment.message";
import type { NewEnrollment } from "./enrollment.model";
import { enrollments as enrollmentsModel } from "./enrollment.model";
import {
	EnrollmentRepository,
	LessonProgressRepository,
} from "./enrollment.repository";

export class EnrollmentService {
	private static instance: EnrollmentService;
	private enrollments: EnrollmentRepository;
	private progress: LessonProgressRepository;
	/** @info - Injected for the same reason as in QuizService: the stub suite has no
	 * database to answer with. See `isLessonVisibleTo`. */
	private lessonVisibility = isLessonVisibleTo;
	private readonly emailQueue = EmailQueueService.getInstance();

	/** @info - Utilities */
	private readonly log = serviceLogger("Enrollment");

	static getInstance(): EnrollmentService {
		if (!this.instance) this.instance = new EnrollmentService();
		return this.instance;
	}

	private constructor() {
		this.enrollments = EnrollmentRepository.getInstance();
		this.progress = LessonProgressRepository.getInstance();
	}

	enroll = async (
		authData: IAuthData,
		courseId: number,
		paymentReference?: string,
	) => {
		/* Dedup: do not enroll twice (user + course â€” not just user) */
		const existing = await this.enrollments.findOne(
			and(
				eq(this.enrollments.getModel().userId as any, authData.id),
				eq(this.enrollments.getModel().courseId as any, courseId),
			)!,
		);

		if (existing) {
			return existing;
		}

		const db = getDb();
		const [courseRow] = await db
			.select({
				title: courses.title,
				communityId: courses.communityId,
				price: courses.price,
				status: courses.status,
				deletedAt: courses.deletedAt,
			})
			.from(courses)
			.where(eq(courses.id, courseId))
			.limit(1);
		if (!courseRow) throwNotFoundError("Course not found");

		/* @info - Enrollment gate: draft/archived/soft-deleted courses are
		 * closed to NEW enrollments. A success payment for THIS user + course
		 * still admits (grace path) so paid-but-unseated buyers aren't locked
		 * out when a course is retired between checkout and enrollment. */
		if (courseRow!.deletedAt || courseRow!.status !== "published") {
			const [paid] = await db
				.select({ id: payments.id })
				.from(payments)
				.where(
					and(
						eq(payments.payerId, Number(authData.id)),
						eq(payments.courseId, courseId),
						eq(payments.status, "success" as any),
					)!,
				)
				.limit(1);
			if (!paid) {
				throwBadRequestError(
					"This course isn't currently accepting enrollments.",
				);
			}
		}

		/* @info - Paid-course gate: a success payment for THIS course + user is required */
		let payment: { id: number } | undefined;
		if ((courseRow!.price ?? 0) > 0) {
			if (!paymentReference)
				throwBadRequestError("Payment required for this course");
			[payment] = await db
				.select({ id: payments.id })
				.from(payments)
				.where(
					and(
						eq(payments.reference, paymentReference!),
						eq(payments.status, "success" as any),
						eq(payments.payerId, Number(authData.id)),
						eq(payments.courseId, courseId),
					)!,
				)
				.limit(1);
			if (!payment)
				throwBadRequestError("Valid payment required for this course");
		}

		const enrollment = await this.enrollments.create({
			userId: authData.id,
			courseId,
		} as any as NewEnrollment);

		/* @info - Link the paid payment to the created enrollment */
		if (payment) {
			await db
				.update(payments)
				.set({ enrollmentId: enrollment.id })
				.where(eq(payments.id, payment!.id));
		}

		/* Queue enrollment-confirmed email */
		let communityName = "Hive";
		if (courseRow!.communityId) {
			const [commRow] = await db
				.select({ name: communities.name })
				.from(communities)
				.where(eq(communities.id, courseRow!.communityId))
				.limit(1);
			communityName = commRow?.name ?? "Hive";
		}

		this.emailQueue.add(EmailJobNames.ENROLLMENT_CONFIRMED as any, {
			message: {
				to: authData.email!,
				subject: `You're enrolled in ${courseRow!.title ?? "your course"}!`,
			},
			template: "enrollment-confirmed" as any,
			locals: {
				studentName: authData.firstName ?? "there",
				courseName: courseRow!.title ?? "your course",
				communityName,
				enrolledAt: new Date().toLocaleDateString("en-US", {
					year: "numeric",
					month: "long",
					day: "numeric",
				}),
				dashboardUrl: `${config.siteUrl}/dashboard`,
			},
		});

		return enrollment;
	};

	/**
	 * @info - `progressPercent` is computed from lesson progress, never read from
	 *         `enrollments.progress_percent`: no write path updates that column, so
	 *         it stayed at its seed value and My Courses showed 0% for a finished
	 *         course. Same rule as the student dashboard (completed / published).
	 */
	list = async (authData: IAuthData) => {
		const rows = (await this.enrollments.findMany(
			eq(this.enrollments.getModel().userId as any, authData.id),
		)) as Array<{ id: number; courseId: number; progressPercent?: number | null }>;
		const db = getDb();

		return Promise.all(
			rows.map(async (enrollment) => {
				const published = await db
					.select({ id: lessons.id })
					.from(lessons)
					.innerJoin(modules, eq(modules.id, lessons.moduleId))
					.where(
						and(
							eq(modules.courseId, enrollment.courseId),
							ne(lessons.status, LessonStatus.DRAFT as any),
						),
					);
				const publishedIds = new Set(published.map((row) => row.id));
				const done = (await this.progress.findByEnrollment(enrollment.id)).filter(
					(row: any) => row.completed && publishedIds.has(row.lessonId),
				).length;
				return {
					...enrollment,
					progressPercent:
						publishedIds.size > 0
							? Math.round((done / publishedIds.size) * 100)
							: 0,
				};
			}),
		);
	};

	get = async (authData: IAuthData, id: number) => {
		return this.assertOwnedEnrollment(authData, id);
	};

	/**
	 * @info - An enrollment belongs to the student it enrolls, to whoever paid for
	 *         it (`enrolledById` is the parent on a parent-bought enrollment; no
	 *         write path sets that column yet, so the payer branch is ready for a
	 *         flow that does) and to an admin. Deliberately not to the course's
	 *         instructor: every instructor view of a cohort is course-scoped
	 *         (`/courses/:courseId/...`), so no screen needs to name an enrollment
	 *         it does not belong to.
	 */
	private isOwnerOrAdmin = (
		enrollment: { userId?: number | null; enrolledById?: number | null },
		authData: IAuthData,
	) => {
		const caller = Number(authData?.id);
		const isCaller = (id?: number | null) =>
			id !== null && id !== undefined && Number(id) === caller;

		return (
			isCaller(enrollment.userId) ||
			isCaller(enrollment.enrolledById) ||
			/* @info - `Array.isArray` as in the sibling services: a malformed session
			 * carrying a roles *string* would otherwise substring-match "admin". */
			(Array.isArray(authData?.roles) && authData.roles.includes("admin"))
		);
	};

	/**
	 * @info - Loads the enrollment and asserts the caller may act on it, returning
	 *         the row so callers use the one they were checked against instead of
	 *         re-reading it. A missing enrollment throws NOT_FOUND rather than
	 *         resolving to undefined, which used to answer these routes with a 200
	 *         and an empty body.
	 *
	 *         A non-numeric id is NOT_FOUND too: it used to reach the repository as
	 *         NaN and answer 500 "an unexpected database error", which tells the
	 *         caller nothing and logs noise for a request that is simply wrong.
	 */
	private assertOwnedEnrollment = async (
		authData: IAuthData,
		enrollmentId: number,
	) => {
		if (!Number.isInteger(enrollmentId)) {
			return throwNotFoundError(EnrollmentMessages.NOT_FOUND);
		}
		const enrollment = await this.enrollments.findById(enrollmentId);
		if (!enrollment) return throwNotFoundError(EnrollmentMessages.NOT_FOUND);
		if (!this.isOwnerOrAdmin(enrollment, authData)) {
			return throwForbiddenError(EnrollmentMessages.FORBIDDEN);
		}
		return enrollment;
	};

	markLessonComplete = async (
		authData: IAuthData,
		enrollmentId: number,
		lessonId: number,
	) => {
		/* @info - Authorize before writing. `upsertProgress` ignores the user it is
		 * handed, so nothing downstream would have stopped a student from marking
		 * lessons complete inside someone else's enrollment. */
		const enrollment = await this.assertOwnedEnrollment(authData, enrollmentId);

		/* @info - An unpublished lesson is the instructor's draft, so completing one
		 * would put a lesson the student cannot even open into their progress and, via
		 * the certificate gate, into their finish line. */
		await assertLessonVisibleTo(authData, lessonId, this.lessonVisibility);
		/* @info - The student the enrollment enrolls, which is not the caller when a
		 * parent or an admin acts: a certificate belongs to the student. */
		const studentId = Number(enrollment.userId);

		const row = await this.progress.upsertProgress(
			enrollmentId,
			lessonId,
			studentId,
		);

		/* @info - After marking, re-evaluate eligibility: enqueue generation when
		 * the student now qualifies (idempotent per user+course, so repeated
		 * completes never double-generate), and hand the verdict back either way
		 * so the learner is told what is still missing instead of being left to
		 * guess. */
		let eligibility: CertificateEligibilityResult | null = null;
		try {
			eligibility = await this._maybeQueueCertificate(studentId, enrollmentId);
		} catch (e) {
			this.log.error("Could not evaluate certificate eligibility", {
				error: e,
				enrollmentId,
			});
		}

		return { row, eligibility };
	};

	/**
	 * @info - Evaluates certificate eligibility for an enrollment and queues
	 *         generation when it passes. Returns the full verdict, which is the
	 *         same object the learner UI renders as a requirements checklist â€”
	 *         the rules live in `evaluateCertificateEligibility`, not here.
	 */
	private _maybeQueueCertificate = async (
		userId: number,
		enrollmentId: number,
	): Promise<CertificateEligibilityResult | null> => {
		const db = getDb();

		const [enrollment] = await db
			.select({ courseId: enrollmentsModel.courseId })
			.from(enrollmentsModel)
			.where(eq(enrollmentsModel.id, enrollmentId))
			.limit(1);
		if (!enrollment) return null;

		const [course] = await db
			.select({
				offerCertificate: courses.offerCertificate,
				minCompletionPercent: courses.minCompletionPercent,
				minQuizScorePercent: courses.minQuizScorePercent,
			})
			.from(courses)
			.where(eq(courses.id, enrollment.courseId))
			.limit(1);
		if (!course) return null;

		const eligibility = await this.evaluateEligibility(userId, enrollmentId, {
			courseId: enrollment.courseId,
			offerCertificate: course.offerCertificate ?? false,
			minCompletionPercent: course.minCompletionPercent ?? 80,
			minQuizScorePercent: course.minQuizScorePercent ?? 0,
		});
		if (!eligibility?.eligible) return eligibility;

		await CertificateQueueService.getInstance().queueCertificate({
			userId,
			courseId: enrollment.courseId,
			enrollmentId,
			completionPercent: eligibility.completionPercent,
			/* @info - The certificate row is NOT NULL on this column and nothing
			 * gates on it, so a null (no quizzes attempted) is stored as 100. */
			quizScorePercent: eligibility.quizScorePercent ?? 100,
		});

		return eligibility;
	};

	/**
	 * @info - Gathers the plain data the pure eligibility rules need and runs
	 *         them. Public so the progress endpoint can explain a decision
	 *         without duplicating any of the queries.
	 */
	evaluateEligibility = async (
		userId: number,
		enrollmentId: number,
		criteria?: {
			courseId: number;
			offerCertificate: boolean;
			minCompletionPercent: number;
			minQuizScorePercent: number;
		},
	): Promise<CertificateEligibilityResult | null> => {
		const db = getDb();

		const resolved =
			criteria ?? (await this._certificateCriteria(enrollmentId));
		if (!resolved) return null;

		/* @info - Published lessons only: drafts cannot be required of a student,
		 * and a completion recorded against one cannot count towards the
		 * threshold. */
		const lessonRows = await db
			.select({ id: lessons.id, type: lessons.type, title: lessons.title })
			.from(lessons)
			.innerJoin(modules, eq(modules.id, lessons.moduleId))
			.where(
				and(
					eq(modules.courseId, resolved.courseId),
					ne(lessons.status, LessonStatus.DRAFT as any),
				),
			);

		const progressRows = await this.progress.findByEnrollment(enrollmentId);

		return evaluateCertificateEligibility({
			offerCertificate: resolved.offerCertificate,
			minCompletionPercent: resolved.minCompletionPercent,
			minQuizScorePercent: resolved.minQuizScorePercent,
			publishedLessonIds: lessonRows.map((lesson) => lesson.id),
			completedLessonIds: progressRows
				.filter((row: any) => row.completed)
				.map((row: any) => row.lessonId),
			quizLessons: await this._quizInputs(
				userId,
				await this._gradedLessons(userId, resolved.courseId, lessonRows),
			),
		});
	};

	/**
	 * @info - Which lessons the certificate gate grades, and how much of each one
	 *         counts.
	 *
	 *         Every quiz lesson, unchanged: they are graded from their attempts.
	 *
	 *         Every assessment lesson too, including the ones the student never
	 *         took. Leaving those out was the bug this replaces: an assessment that
	 *         was never started (or was started and never submitted on an untimed
	 *         one) produced no row here, so the gate had nothing to refuse and a
	 *         certificate could be earned without sitting it.
	 *
	 *         An assessment counts ONCE ITS SESSION IS CLOSED (`submitted` or past
	 *         its deadline), which is also when it is graded. Before that the
	 *         autosaved `quiz_attempts` rows are a half-typed paper, so they are
	 *         reported as not attempted rather than scored.
	 */
	private _gradedLessons = async (
		userId: number,
		courseId: number,
		lessonRows: Array<{
			id: number;
			type: string | null;
			title: string | null;
		}>,
	): Promise<
		Array<{
			id: number;
			title: string | null;
			kind: "quiz" | "assessment";
			/** False while an assessment's session is still open or was never opened. */
			graded: boolean;
		}>
	> => {
		const quizzes = lessonRows
			.filter((lesson) => lesson.type === "quiz")
			.map((lesson) => ({
				id: lesson.id,
				title: lesson.title,
				kind: "quiz" as const,
				graded: true,
			}));
		const assessments = lessonRows.filter(
			(lesson) => lesson.type === "assessment",
		);
		if (assessments.length === 0) return quizzes;

		const db = getDb();
		const closed = await db
			.select({ lessonId: assessmentSessions.lessonId })
			.from(assessmentSessions)
			.innerJoin(lessons, eq(lessons.id, assessmentSessions.lessonId))
			.innerJoin(modules, eq(modules.id, lessons.moduleId))
			.where(
				and(
					eq(assessmentSessions.userId, userId),
					eq(modules.courseId, courseId),
					/* @info - Closed means submitted OR past the deadline, which is the same
					 * `assessmentState` rule the student endpoints use, expressed in SQL so
					 * the whole course is resolved in one query. An untimed assessment with
					 * no submission never closes. */
					sql`(
							${assessmentSessions.submittedAt} IS NOT NULL
							OR (
								${lessons.timeLimitMinutes} IS NOT NULL
								AND now() > ${assessmentSessions.startedAt}
									+ (${lessons.timeLimitMinutes} * interval '1 minute')
							)
						)`,
				),
			);
		const closedIds = new Set(closed.map((row) => row.lessonId));

		return [
			...quizzes,
			...assessments.map((lesson) => ({
				id: lesson.id,
				title: lesson.title,
				kind: "assessment" as const,
				graded: closedIds.has(lesson.id),
			})),
		];
	};

	/** @info - The course's certificate settings, resolved from an enrollment. */
	private _certificateCriteria = async (enrollmentId: number) => {
		const db = getDb();
		const [enrollment] = await db
			.select({ courseId: enrollmentsModel.courseId })
			.from(enrollmentsModel)
			.where(eq(enrollmentsModel.id, enrollmentId))
			.limit(1);
		if (!enrollment) return null;

		const [course] = await db
			.select({
				offerCertificate: courses.offerCertificate,
				minCompletionPercent: courses.minCompletionPercent,
				minQuizScorePercent: courses.minQuizScorePercent,
			})
			.from(courses)
			.where(eq(courses.id, enrollment.courseId))
			.limit(1);
		if (!course) return null;

		return {
			courseId: enrollment.courseId,
			offerCertificate: course.offerCertificate ?? false,
			minCompletionPercent: course.minCompletionPercent ?? 80,
			minQuizScorePercent: course.minQuizScorePercent ?? 0,
		};
	};

	/**
	 * @info - Per-quiz attempt data. Two counts per quiz lesson: the questions
	 *         that exist (the score denominator, so unanswered questions count
	 *         against the student) and the ones currently answered correctly.
	 *         Note `quiz_attempts` holds ONE row per question, upserted on
	 *         re-submission, so these are current standings rather than a
	 *         history of every attempt.
	 */
	private _quizInputs = async (
		userId: number,
		quizLessons: Array<{
			id: number;
			title: string | null;
			kind: "quiz" | "assessment";
			graded: boolean;
		}>,
	): Promise<CertificateQuizInput[]> => {
		const db = getDb();
		const inputs: CertificateQuizInput[] = [];

		for (const lesson of quizLessons) {
			const [authored] = await db
				.select({ total: count() })
				.from(quizQuestions)
				.where(eq(quizQuestions.lessonId, lesson.id));

			/* @info - An assessment whose session is still open reports zero answered:
			 * its rows are autosave, not a submission, and scoring them would grade a
			 * paper the student is still writing. */
			if (!lesson.graded) {
				inputs.push({
					lessonId: lesson.id,
					title:
						lesson.title?.trim() ||
						(lesson.kind === "assessment" ? "Assessment" : "Quiz"),
					totalQuestions: Number(authored?.total ?? 0),
					correctAnswers: 0,
					attempted: false,
				});
				continue;
			}

			const [correct] = await db
				.select({ total: count() })
				.from(quizAttempts)
				.where(
					and(
						eq(quizAttempts.userId, userId),
						eq(quizAttempts.lessonId, lesson.id),
						eq(quizAttempts.isCorrect, true),
					),
				);
			const [attempted] = await db
				.select({ total: count() })
				.from(quizAttempts)
				.where(
					and(
						eq(quizAttempts.userId, userId),
						eq(quizAttempts.lessonId, lesson.id),
					),
				);

			inputs.push({
				lessonId: lesson.id,
				title:
					lesson.title?.trim() ||
					(lesson.kind === "assessment" ? "Assessment" : "Quiz"),
				totalQuestions: Number(authored?.total ?? 0),
				correctAnswers: Number(correct?.total ?? 0),
				attempted: Number(attempted?.total ?? 0) > 0,
			});
		}

		return inputs;
	};

	/**
	 * @info - Lesson progress plus the certificate verdict, for the learn page.
	 *         Attached here rather than behind a new endpoint so the learner's
	 *         checklist costs no extra round trip.
	 */
	getLessonProgress = async (authData: IAuthData, enrollmentId: number) => {
		const enrollment = await this.assertOwnedEnrollment(authData, enrollmentId);
		const studentId = Number(enrollment.userId);

		const data = await this.progress.findByEnrollment(enrollmentId);

		let eligibility: CertificateEligibilityResult | null = null;
		try {
			eligibility = await this.evaluateEligibility(studentId, enrollmentId);
		} catch (e) {
			this.log.error("Could not evaluate certificate eligibility", {
				error: e,
				enrollmentId,
			});
		}

		return { data, eligibility };
	};
}
