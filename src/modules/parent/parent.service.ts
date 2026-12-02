import { and, desc, eq, inArray, max, ne, sql } from "drizzle-orm";
import { TTL } from "@/constants/ttl.constant";
import { getDb } from "@/db/postgres.db";
import { ageInYears, isAdult } from "@/helpers/audience.helper";
import { withPresignedUrl } from "@/helpers/storage.helper";
import {
	throwConflictError,
	throwForbiddenError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import {
	assignmentSubmissions,
	quizAttempts,
} from "@/modules/assessments/assessment.model";
import { courses, lessons } from "@/modules/courses/course.model";
import {
	enrollments,
	lessonProgress,
} from "@/modules/enrollments/enrollment.model";
import { users } from "@/modules/user/user.model";
import { user_roles } from "@/modules/user/user-role.model";
import { CacheService } from "@/services/cache.service";
import { EncryptionService } from "@/services/encryption.service";
import { logger } from "@/utils";
import { ParentMessages } from "./parent.message";
import { parentChildLinks } from "./parent.model";

import { ParentRepository } from "./parent.repository";
import type { CreateChildInput } from "./parent.schema";

/* @info - Shared with the login path, which owns writing these keys. Unlocking deletes them. */
export const loginLockKey = (username: string) => `auth:lock:u:${username}`;
export const loginFailKey = (username: string) => `auth:fail:u:${username}`;

export class ParentService {
	private static instance: ParentService;
	private readonly repo = ParentRepository.getInstance();
	private readonly encryption = EncryptionService.getInstance();
	private readonly cache = CacheService.getInstance();

	static getInstance(): ParentService {
		if (!this.instance) this.instance = new ParentService();
		return this.instance;
	}

	/** @info - 10 child creations an hour per guardian (D13). */
	private spendCreateBudget = async (parentId: number) => {
		const used = await this.cache.incrBy(
			`par:create:${parentId}`,
			1,
			TTL.IN_AN_HOUR,
		);
		if (used > 10) {
			throwConflictError(
				"You have added several children already. Try again in an hour.",
			);
		}
	};

	createChild = async (parentId: number, input: CreateChildInput) => {
		await this.spendCreateBudget(parentId);

		const age = ageInYears(input.dateOfBirth);
		/* @info - A managed account exists because a guardian controls a minor's credentials. */
		if (age === null || age >= 18) {
			throwConflictError(ParentMessages.CHILD_NOT_MINOR);
		}

		const username = input.username.toLowerCase();
		const [taken] = await this.repo.findUserByUsername(username);
		if (taken) throwConflictError(ParentMessages.USERNAME_TAKEN);

		const passwordHash = await this.encryption.hash(input.password);
		const db = getDb();

		const { child, link } = await db.transaction(async (tx) => {
			const [createdChild] = await tx
				.insert(users)
				.values({
					firstName: input.firstName,
					lastName: input.lastName,
					email: null,
					username,
					dateOfBirth: input.dateOfBirth,
					accountType: "managed",
					/* @info - The guardian typed this password, so the child must replace it. */
					mustChangePassword: true,
					passwordHash,
					onboarded: true,
				})
				.returning();
			/* @info - returning() is an array by type; an insert that returns nothing means the
			 *  transaction is already broken, so fail loudly rather than half-write a family. */
			if (!createdChild) throw new Error("child insert returned no row");

			await tx
				.insert(user_roles)
				.values({ userId: createdChild.id, role: "student" });

			const [createdLink] = await tx
				.insert(parentChildLinks)
				.values({
					parentId,
					studentId: createdChild.id,
					status: "active",
					relationship: input.relationship,
					isPrimary: true,
					consentGivenAt: new Date(),
					consentMethod: "parent_created",
					consentPolicyVersion: "2026-11-29",
				})
				.returning();
			if (!createdLink) throw new Error("link insert returned no row");

			return { child: createdChild, link: createdLink };
		});

		await this.repo.ensureParentProfile(parentId);
		logger.info("parent.child_created", {
			parentId,
			childId: child.id,
			linkId: link.id,
		});

		/* @info - No password in the response, ever (D10). */
		return {
			child: {
				userId: child.id,
				name: `${child.firstName} ${child.lastName}`,
				username: child.username,
				accountType: child.accountType,
			},
			link: {
				id: link.id,
				status: link.status,
				relationship: link.relationship,
				isPrimary: link.isPrimary,
				consentMethod: link.consentMethod,
				consentGivenAt: link.consentGivenAt,
			},
		};
	};

	/** @info - The rule the whole parent side rests on. Loads the caller's own live link, or
	 *  404s: another guardian's link must be indistinguishable from one that does not exist. */
	requireLiveLink = async (
		parentId: number,
		linkId: number,
	): Promise<{
		id: number;
		studentId: number;
		status: string;
		relationship: string | null;
		isPrimary: boolean;
		consentMethod: string | null;
		consentGivenAt: Date | null;
	}> => {
		/* @info - A path segment that is not a whole number reached the query as NaN and answered
		 *  500. It is the same 404 as a link that is not yours, so nothing is revealed. */
		if (!Number.isInteger(linkId) || linkId < 1) {
			return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		}
		const link = await this.repo.findLiveLink(parentId, linkId);
		const studentId = link?.studentId ?? null;
		/* @info - `return throw...` narrows; a bare call statement does not (the helpers are
		 *  exported through a barrel, so the compiler cannot see them as terminating). */
		if (!link) return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		if (studentId === null) {
			return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		}
		return {
			id: link.id,
			studentId,
			status: link.status,
			relationship: link.relationship,
			isPrimary: link.isPrimary,
			consentMethod: link.consentMethod,
			consentGivenAt: link.consentGivenAt,
		};
	};

	resetChildPassword = async (
		parentId: number,
		linkId: number,
		password: string,
	) => {
		const link = await this.requireLiveLink(parentId, linkId);
		await this.assertChildIsMinor(link.studentId);
		const passwordHash = await this.encryption.hash(password);

		await getDb()
			.update(users)
			.set({
				passwordHash,
				mustChangePassword: true,
				passwordChangedAt: new Date(),
			})
			.where(eq(users.id, link.studentId));

		logger.info("parent.child_password_reset", {
			parentId,
			childId: link.studentId,
		});
	};

	/**
	 * @info - The one rule for "a guardian acts for this child" outside the parent module (paying
	 *  for a course). An ACTIVE link to a MINOR, or a 404 that is the same for a stranger's child,
	 *  an unknown id and an adult: nothing is revealed about who the student is.
	 */
	assertCanActFor = async (parentId: number, studentId: number) => {
		if (!Number.isInteger(studentId) || studentId < 1) {
			return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		}
		const [link] = await getDb()
			.select({ id: parentChildLinks.id })
			.from(parentChildLinks)
			.where(
				and(
					eq(parentChildLinks.parentId, parentId),
					eq(parentChildLinks.studentId, studentId),
					eq(parentChildLinks.status, "active"),
				),
			)
			.limit(1);
		if (!link) return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		await this.assertChildIsMinor(studentId);
	};

	/** @info - Runs before the upload middleware, so a stranger's link is a 404 before any file is stored. */
	assertOwnLink = async (parentId: number, linkId: number) => {
		const link = await this.requireLiveLink(parentId, linkId);
		await this.assertChildIsMinor(link.studentId);
	};

	/** @info - The file is already stored by the upload middleware; this only points the child at it. */
	setChildAvatar = async (parentId: number, linkId: number, key: string) => {
		const link = await this.requireLiveLink(parentId, linkId);
		await this.assertChildIsMinor(link.studentId);
		await getDb()
			.update(users)
			.set({ avatarUrl: key })
			.where(eq(users.id, link.studentId));
		return withPresignedUrl({ avatarUrl: key }, "avatarUrl");
	};

	/**
	 * @info - The 18th birthday ends a guardian's control of the credentials, not their read. A
	 *  link stays active until the student removes it, but reset and unlock stop here.
	 */
	private assertChildIsMinor = async (studentId: number) => {
		const [child] = await getDb()
			.select({ dateOfBirth: users.dateOfBirth })
			.from(users)
			.where(eq(users.id, studentId))
			.limit(1);
		if (!child) return throwNotFoundError(ParentMessages.LINK_NOT_FOUND);
		if (isAdult(child.dateOfBirth)) {
			return throwForbiddenError(ParentMessages.CHILD_IS_ADULT);
		}
	};

	unlockChild = async (parentId: number, linkId: number) => {
		const link = await this.requireLiveLink(parentId, linkId);
		await this.assertChildIsMinor(link.studentId);
		const [child] = await getDb()
			.select({ username: users.username })
			.from(users)
			.where(eq(users.id, link.studentId))
			.limit(1);
		const username = child?.username;

		if (username) {
			await this.cache.deleteMany([
				loginLockKey(username),
				loginFailKey(username),
			]);
		}

		/* @info - A guardian clearing a lock is a deliberate weakening of a security control;
		 *  keep the trail even when the account had no lock. */
		logger.info("parent.child_unlock", {
			parentId,
			childId: link.studentId,
			username,
			at: new Date().toISOString(),
		});
	};

	listChildren = async (parentId: number) => {
		const links = await this.repo.listLinksForParent(parentId);
		const childIds = links
			.map((link) => link.studentId)
			.filter((id): id is number => id !== null);
		if (childIds.length === 0) return { children: [] };

		const rows = await getDb()
			.select({
				id: users.id,
				firstName: users.firstName,
				lastName: users.lastName,
				username: users.username,
				avatarUrl: users.avatarUrl,
				dateOfBirth: users.dateOfBirth,
			})
			.from(users)
			.where(inArray(users.id, childIds));
		const byId = new Map(rows.map((row) => [row.id, row]));

		return {
			children: links.map((link) => {
				const child = link.studentId ? byId.get(link.studentId) : undefined;
				return {
					linkId: link.id,
					userId: link.studentId,
					name: child ? `${child.firstName} ${child.lastName}` : null,
					username: child?.username ?? null,
					avatarUrl: withPresignedUrl({ avatarUrl: child?.avatarUrl ?? null }, "avatarUrl")
						.avatarUrl,
					status: link.status,
					relationship: link.relationship,
					isPrimary: link.isPrimary,
					consentMethod: link.consentMethod,
					consentGivenAt: link.consentGivenAt,
					/* @info - The UI hides Reset and Unlock for an adult; the server refuses them
					 * anyway, so this only spares the guardian a pointless 403. */
					isAdult: child ? isAdult(child.dateOfBirth) : false,
				};
			}),
		};
	};

	/**
	 * @info - One read model for the children list and the child detail page, so the two screens
	 * cannot disagree (spec D9). Academic facts only: no typed answers, no feedback text, no
	 * messages, no tutor questions.
	 */
	childOverview = async (parentId: number, linkId: number) => {
		const link = await this.requireLiveLink(parentId, linkId);
		const childId = link.studentId;
		const db = getDb();

		const [child] = await db
			.select({
				id: users.id,
				firstName: users.firstName,
				lastName: users.lastName,
				username: users.username,
				avatarUrl: users.avatarUrl,
				dateOfBirth: users.dateOfBirth,
			})
			.from(users)
			.where(eq(users.id, childId))
			.limit(1);

		const courseRows = await db
			.select({
				enrollmentId: enrollments.id,
				courseId: courses.id,
				title: courses.title,
				slug: courses.slug,
				coverImageUrl: courses.coverImageUrl,
				enrolledAt: enrollments.createdAt,
				lessonTotal: sql<number>`(
					SELECT count(*) FROM lessons l
					JOIN modules m ON m.id = l.module_id
					WHERE m.course_id = ${courses.id} AND l.status <> 'draft'
				)`,
				lessonDone: sql<number>`(
					SELECT count(*) FROM lesson_progress lp
					WHERE lp.enrollment_id = ${enrollments.id} AND lp.completed = true
				)`,
			})
			.from(enrollments)
			.innerJoin(courses, eq(courses.id, enrollments.courseId))
			.where(and(eq(enrollments.userId, childId), ne(courses.status, "draft")))
			.orderBy(desc(enrollments.createdAt));

		/* @info - Best score per quiz lesson, from correct answers over that lesson's questions. */
		const quizRows = await db
			.select({
				lessonId: quizAttempts.lessonId,
				title: lessons.title,
				correct: sql<number>`sum(case when ${quizAttempts.isCorrect} then 1 else 0 end)`,
				totalQuestions: sql<number>`(
					SELECT count(*) FROM quiz_questions qq WHERE qq.lesson_id = ${quizAttempts.lessonId}
				)`,
				lastAttemptAt: max(quizAttempts.attemptedAt),
			})
			.from(quizAttempts)
			.innerJoin(lessons, eq(lessons.id, quizAttempts.lessonId))
			.where(eq(quizAttempts.userId, childId))
			.groupBy(quizAttempts.lessonId, lessons.title)
			.orderBy(desc(max(quizAttempts.attemptedAt)));

		const assignmentRows = await db
			.select({
				lessonId: assignmentSubmissions.lessonId,
				title: lessons.title,
				status: assignmentSubmissions.status,
				score: assignmentSubmissions.score,
				submittedAt: assignmentSubmissions.submittedAt,
				gradedAt: assignmentSubmissions.gradedAt,
			})
			.from(assignmentSubmissions)
			.innerJoin(lessons, eq(lessons.id, assignmentSubmissions.lessonId))
			.where(eq(assignmentSubmissions.userId, childId))
			.orderBy(desc(assignmentSubmissions.submittedAt));

		/* @info - Streak counts distinct active days, so two lessons in one evening is one day. */
		const days = await db
			.select({
				day: sql<string>`date_trunc('day', ${lessonProgress.updatedAt})`,
			})
			.from(lessonProgress)
			.innerJoin(enrollments, eq(enrollments.id, lessonProgress.enrollmentId))
			.where(eq(enrollments.userId, childId))
			.groupBy(sql`date_trunc('day', ${lessonProgress.updatedAt})`)
			.orderBy(desc(sql`date_trunc('day', ${lessonProgress.updatedAt})`));

		const activeDays = days
			.map((row) => new Date(row.day).getTime())
			.filter((time) => Number.isFinite(time))
			.sort((a, b) => b - a);
		const lastActiveAt = activeDays.at(0) ?? null;
		let streakDays = 0;
		if (lastActiveAt !== null) {
			const dayMs = 24 * 60 * 60 * 1000;
			const today = new Date();
			const todayStart = Date.UTC(
				today.getUTCFullYear(),
				today.getUTCMonth(),
				today.getUTCDate(),
			);
			if (Math.floor((todayStart - lastActiveAt) / dayMs) <= 1) {
				streakDays = 1;
				for (let i = 1; i < activeDays.length; i++) {
					const newer = activeDays[i - 1] ?? 0;
					const older = activeDays[i] ?? 0;
					if (newer - older === dayMs) streakDays++;
					else break;
				}
			}
		}

		const coursesOut = courseRows.map((row) => {
			const total = Number(row.lessonTotal ?? 0);
			const done = Number(row.lessonDone ?? 0);
			return {
				enrollmentId: row.enrollmentId,
				courseId: row.courseId,
				title: row.title,
				slug: row.slug,
				coverImageUrl: row.coverImageUrl,
				enrolledAt: row.enrolledAt,
				lessonsDone: done,
				lessonsTotal: total,
				progressPercent: total > 0 ? Math.round((done / total) * 100) : 0,
			};
		});

		return {
			link: {
				id: link.id,
				relationship: link.relationship,
				isPrimary: link.isPrimary,
				consentMethod: link.consentMethod,
				consentGivenAt: link.consentGivenAt,
			},
			child: child
				? {
						userId: child.id,
						name: `${child.firstName} ${child.lastName}`,
						username: child.username,
						avatarUrl: withPresignedUrl({ avatarUrl: child.avatarUrl }, "avatarUrl")
							.avatarUrl,
						dateOfBirth: child.dateOfBirth,
					}
				: null,
			summary: {
				courses: coursesOut.length,
				lessonsDone: coursesOut.reduce((sum, row) => sum + row.lessonsDone, 0),
				quizzesTaken: quizRows.length,
				lastActiveAt:
					lastActiveAt === null ? null : new Date(lastActiveAt).toISOString(),
				streakDays,
				daysActiveLastWeek: activeDays.filter(
					(day) => Date.now() - day <= 7 * 24 * 60 * 60 * 1000,
				).length,
			},
			courses: coursesOut,
			quizzes: quizRows.map((row) => ({
				lessonId: row.lessonId,
				title: row.title,
				correct: Number(row.correct ?? 0),
				totalQuestions: Number(row.totalQuestions ?? 0),
				scorePercent:
					Number(row.totalQuestions ?? 0) > 0
						? Math.round(
								(Number(row.correct ?? 0) / Number(row.totalQuestions)) * 100,
							)
						: null,
				lastAttemptAt: row.lastAttemptAt,
			})),
			/* @info - Score and status only: `feedback` can quote the child's own writing (D9). */
			assignments: assignmentRows.map((row) => ({
				lessonId: row.lessonId,
				title: row.title,
				status: row.status,
				score: row.score,
				submittedAt: row.submittedAt,
				gradedAt: row.gradedAt,
			})),
		};
	};

	/** @info - The role is read from user_roles, never from the token, so a stale token cannot
	 *  grant it. A user holds at most one working role (migration 0027). */
	assertParent = async (userId: number) => {
		const rows = await getDb()
			.select({ role: user_roles.role })
			.from(user_roles)
			.where(and(eq(user_roles.userId, userId), eq(user_roles.role, "parent")))
			.limit(1);
		if (rows.length === 0) {
			return throwForbiddenError(ParentMessages.NOT_A_PARENT);
		}
	};
}

export const ParentServiceMessages = ParentMessages;
