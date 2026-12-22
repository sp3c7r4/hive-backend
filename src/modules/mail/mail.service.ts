import { and, count, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { EmailTemplates } from "@/enums";
import { EmailJobNames } from "@/enums/queue/queue.enums";
import {
	throwBadRequestError,
	throwForbiddenError,
	throwNotFoundError,
	throwRateLimitError,
} from "@/helpers/errors/throw-errors";
import { sanitizeRichText } from "@/helpers/sanitize-html.helper";
import {
	communities,
	communityMembers,
} from "@/modules/communities/community.model";
import { courses } from "@/modules/courses/course.model";
import { signUnsubscribeToken } from "@/modules/email-preferences/unsubscribe-token";
import { enrollments } from "@/modules/enrollments/enrollment.model";
import { users } from "@/modules/user/user.model";
import { EmailQueueService } from "@/services/queues/email.queue.service";
import {
	type Candidate,
	classify,
	type Skipped,
	safeSenderName,
} from "./mail.audience";
import { MAIL_LIMITS, MailMessages } from "./mail.message";
import { mailMessages, mailRecipients } from "./mail.model";
import type { Audience } from "./mail.schema";

const DAY = 24 * 60 * 60 * 1000;

interface Resolved {
	kind: Audience["kind"];
	ref: number | null;
	label: string;
	candidates: Candidate[];
	/** @info - Selected ids that are not active members: counted, never revealed. */
	unknown: number;
}

/** @info - Text only: used to refuse a body that is nothing but empty tags. */
const plainText = (html: string) =>
	html
		.replace(/<[^>]*>/g, " ")
		.replace(/&nbsp;/g, " ")
		.trim();

export class MailService {
	private static instance: MailService;
	static getInstance(): MailService {
		if (!this.instance) this.instance = new MailService();
		return this.instance;
	}

	/** @info - Community owner or admin who is not blocked (D3). */
	private assertCommunityAdmin = async (
		communityId: number,
		userId: number,
	) => {
		const [member] = await getDb()
			.select({
				role: communityMembers.memberRole,
				status: communityMembers.status,
			})
			.from(communityMembers)
			.where(
				and(
					eq(communityMembers.communityId, communityId),
					eq(communityMembers.userId, userId),
				),
			)
			.limit(1);
		if (
			!member ||
			member.status === "blocked" ||
			(member.role !== "owner" && member.role !== "admin")
		)
			throwForbiddenError(MailMessages.NOT_YOURS);
	};

	private communityBySlug = async (slug: string) => {
		const [community] = await getDb()
			.select({ id: communities.id, name: communities.name })
			.from(communities)
			.where(and(eq(communities.slug, slug), isNull(communities.deletedAt)))
			.limit(1);
		if (!community) throwNotFoundError(MailMessages.COMMUNITY_NOT_FOUND);
		return community!;
	};

	private resolve = async (
		senderId: number,
		audience: Audience,
	): Promise<Resolved> => {
		const db = getDb();
		const userCols = {
			userId: users.id,
			email: users.email,
			firstName: users.firstName,
			verifiedAt: users.emailVerifiedAt,
			offAt: users.marketingEmailsOffAt,
			deletedAt: users.deletedAt,
		};
		const toCandidate = (
			r: {
				userId: number;
				email: string | null;
				firstName: string;
				verifiedAt: Date | null;
				offAt: Date | null;
				deletedAt: Date | null;
			},
			active: boolean,
		): Candidate => ({
			userId: r.userId,
			email: r.email,
			firstName: r.firstName,
			inactive: !active || r.deletedAt !== null,
			verified: r.verifiedAt !== null,
			unsubscribed: r.offAt !== null,
		});

		if (audience.kind === "course") {
			const [course] = await db
				.select({
					id: courses.id,
					title: courses.title,
					owner: courses.instructorId,
				})
				.from(courses)
				.where(eq(courses.id, audience.courseId))
				.limit(1);
			if (!course) throwNotFoundError(MailMessages.COURSE_NOT_FOUND);
			if (course!.owner !== senderId)
				throwForbiddenError(MailMessages.NOT_YOURS);
			const rows = await db
				.select(userCols)
				.from(enrollments)
				.innerJoin(users, eq(users.id, enrollments.userId))
				.where(
					and(
						eq(enrollments.courseId, course!.id),
						isNull(enrollments.deletedAt),
					),
				);
			return {
				kind: "course",
				ref: course!.id,
				label: course!.title,
				candidates: rows
					.filter((r) => r.userId !== senderId)
					.map((r) => toCandidate(r, true)),
				unknown: 0,
			};
		}

		if (audience.kind === "selected" && !audience.communitySlug) {
			/* @info - Across communities: only memberships in communities the sender OWNS count, the
			 * same scope as GET /members. Someone active in any of them is eligible once. */
			const wantedIds = [...new Set(audience.userIds)];
			const rows = await db
				.select({ ...userCols, status: communityMembers.status })
				.from(communityMembers)
				.innerJoin(
					communities,
					eq(communities.id, communityMembers.communityId),
				)
				.innerJoin(users, eq(users.id, communityMembers.userId))
				.where(
					and(
						eq(communities.ownerId, senderId),
						isNull(communities.deletedAt),
						inArray(communityMembers.userId, wantedIds),
					),
				);
			const byUser = new Map<number, (typeof rows)[number]>();
			for (const r of rows) {
				if (r.userId === senderId) continue;
				const seen = byUser.get(r.userId);
				if (!seen || (seen.status !== "active" && r.status === "active"))
					byUser.set(r.userId, r);
			}
			return {
				kind: "selected",
				ref: null,
				label: "Selected members",
				candidates: [...byUser.values()].map((r) =>
					toCandidate(r, r.status === "active"),
				),
				unknown: wantedIds.filter((id) => id !== senderId && !byUser.has(id))
					.length,
			};
		}
		const slug =
			audience.kind === "community"
				? audience.slug
				: (audience.communitySlug as string);
		const community = await this.communityBySlug(slug);
		await this.assertCommunityAdmin(community.id, senderId);
		const rows = await db
			.select({ ...userCols, status: communityMembers.status })
			.from(communityMembers)
			.innerJoin(users, eq(users.id, communityMembers.userId))
			.where(eq(communityMembers.communityId, community.id));
		const others = rows.filter((r) => r.userId !== senderId);
		if (audience.kind === "community") {
			return {
				kind: "community",
				ref: community.id,
				label: community.name,
				candidates: others.map((r) => toCandidate(r, r.status === "active")),
				unknown: 0,
			};
		}
		const wanted = new Set(audience.userIds);
		const found = others.filter((r) => wanted.has(r.userId));
		const known = new Set(others.map((r) => r.userId));
		/* @info - AC3: an id that is not a member (or is the sender) is only a number in `inactive`. */
		const unknown = [...wanted].filter(
			(id) => !known.has(id) && id !== senderId,
		).length;
		return {
			kind: "selected",
			ref: community.id,
			label: `${community.name} (selected members)`,
			candidates: found.map((r) => toCandidate(r, r.status === "active")),
			unknown,
		};
	};

	private summarize = (r: Resolved) => {
		const { send, skipped } = classify(r.candidates);
		skipped.inactive += r.unknown;
		return {
			send,
			skipped,
			total: r.candidates.length + r.unknown,
			label: r.label,
		};
	};

	/** @info - POST /mail/audience: who would get it. Writes nothing. */
	preview = async (senderId: number, audience: Audience) => {
		const s = this.summarize(await this.resolve(senderId, audience));
		return {
			label: s.label,
			total: s.total,
			willSend: s.send.length,
			skipped: s.skipped,
		};
	};

	private shape = (
		m: typeof mailMessages.$inferSelect,
		counts: Record<string, number>,
	) => ({
		id: m.id,
		subject: m.subject,
		audienceKind: m.audienceKind,
		audienceLabel: m.audienceLabel,
		createdAt: m.createdAt,
		status: m.completedAt ? "completed" : "queued",
		counts: {
			total: m.recipientsTotal + m.skippedUnsubscribed + m.skippedOther,
			sent: counts.sent ?? 0,
			failed: counts.failed ?? 0,
			queued: counts.queued ?? 0,
			skipped: m.skippedUnsubscribed + m.skippedOther,
		},
	});

	private countsFor = async (ids: number[]) => {
		const out = new Map<number, Record<string, number>>();
		if (!ids.length) return out;
		const rows = await getDb()
			.select({
				messageId: mailRecipients.messageId,
				status: mailRecipients.status,
				n: count(),
			})
			.from(mailRecipients)
			.where(inArray(mailRecipients.messageId, ids))
			.groupBy(mailRecipients.messageId, mailRecipients.status);
		for (const r of rows)
			out.set(r.messageId, {
				...(out.get(r.messageId) ?? {}),
				[r.status]: Number(r.n),
			});
		return out;
	};

	/** @info - POST /mail/messages. Returns `{ created, data }`; created=false for a repeated key. */
	send = async (
		senderId: number,
		input: {
			audience: Audience;
			subject: string;
			bodyHtml: string;
			idempotencyKey: string;
		},
	) => {
		const db = getDb();
		const existing = await this.findByKey(senderId, input.idempotencyKey);
		if (existing) return { created: false as const, data: existing };

		const resolved = await this.resolve(senderId, input.audience);
		const s = this.summarize(resolved);
		if (s.send.length === 0) throwBadRequestError(MailMessages.NOBODY);
		if (s.send.length > MAIL_LIMITS.perMessage)
			throwBadRequestError(MailMessages.TOO_MANY_RECIPIENTS);

		/* @info - Sanitized on write, and again when the template renders. No images (D6). */
		const bodyHtml = sanitizeRichText(input.bodyHtml, { allowImages: false });
		if (!plainText(bodyHtml)) throwBadRequestError(MailMessages.EMPTY_BODY);

		const [day] = await db
			.select({
				messages: count(),
				people: sql<number>`coalesce(sum(${mailMessages.recipientsTotal}), 0)`,
			})
			.from(mailMessages)
			.where(
				and(
					eq(mailMessages.ownerId, senderId),
					gte(mailMessages.createdAt, new Date(Date.now() - DAY)),
				),
			);
		if (Number(day?.messages ?? 0) >= MAIL_LIMITS.messagesPerDay)
			throwRateLimitError(MailMessages.DAILY_MESSAGES);
		if (Number(day?.people ?? 0) + s.send.length > MAIL_LIMITS.recipientsPerDay)
			throwRateLimitError(MailMessages.DAILY_RECIPIENTS);

		const [sender] = await db
			.select({ first: users.firstName, last: users.lastName })
			.from(users)
			.where(eq(users.id, senderId))
			.limit(1);
		const senderName = safeSenderName(sender?.first ?? "", sender?.last ?? "");

		const inserted = await db.transaction(async (tx) => {
			const [message] = await tx
				.insert(mailMessages)
				.values({
					ownerId: senderId,
					subject: input.subject,
					bodyHtml,
					audienceKind: resolved.kind,
					audienceRef: resolved.ref,
					audienceLabel: resolved.label.slice(0, 200),
					recipientsTotal: s.send.length,
					skippedUnsubscribed: s.skipped.unsubscribed,
					skippedOther: s.skipped.inactive + s.skipped.unverified,
					idempotencyKey: input.idempotencyKey,
				})
				.onConflictDoNothing()
				.returning();
			if (!message) return null;
			const recipients = await tx
				.insert(mailRecipients)
				.values(
					s.send.map((c) => ({ messageId: message.id, userId: c.userId })),
				)
				.returning({ id: mailRecipients.id, userId: mailRecipients.userId });
			return { message, recipients };
		});
		if (!inserted) {
			/* @info - Lost the race on the unique key: the other request is the first message. */
			const first = await this.findByKey(senderId, input.idempotencyKey);
			if (first) return { created: false as const, data: first };
			throwBadRequestError(MailMessages.NOBODY);
		}

		const { message, recipients } = inserted!;
		const queue = EmailQueueService.getInstance();
		const byUser = new Map(s.send.map((c) => [c.userId, c]));
		const failedIds: number[] = [];
		for (const r of recipients) {
			const c = byUser.get(r.userId as number)!;
			const token = signUnsubscribeToken(c.userId);
			try {
				await queue.add(EmailJobNames.INSTRUCTOR_MESSAGE, {
					message: {
						to: c.email as string,
						subject: message.subject,
						headers: {
							"List-Unsubscribe": `<${config.getEnvUrl()}/api/v1/email/unsubscribe/${token}>`,
							"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
						},
					},
					template: EmailTemplates.INSTRUCTOR_MESSAGE as any,
					locals: {
						senderName,
						audienceLabel: message.audienceLabel,
						subject: message.subject,
						bodyHtml,
						siteUrl: config.siteUrl,
						unsubscribeUrl: `${config.siteUrl}/unsubscribe?t=${token}`,
					},
					identifier: "notification",
					fromName: `${senderName} via Hive`,
					track: { recipientId: r.id },
					idempotencyKey: `mail:${message.id}:${c.userId}`,
				} as any);
			} catch {
				failedIds.push(r.id);
			}
		}
		if (failedIds.length)
			await db
				.update(mailRecipients)
				.set({
					status: "failed",
					reason: "Could not be queued",
					updatedAt: new Date(),
				})
				.where(inArray(mailRecipients.id, failedIds));

		return {
			created: true as const,
			data: {
				id: message.id,
				status: "queued" as const,
				willSend: s.send.length,
				skipped: s.skipped,
			},
		};
	};

	private findByKey = async (ownerId: number, key: string) => {
		const [m] = await getDb()
			.select()
			.from(mailMessages)
			.where(
				and(
					eq(mailMessages.ownerId, ownerId),
					eq(mailMessages.idempotencyKey, key),
				),
			)
			.limit(1);
		if (!m) return null;
		return {
			id: m.id,
			status: "queued" as const,
			willSend: m.recipientsTotal,
			skipped: {
				unsubscribed: m.skippedUnsubscribed,
				inactive: m.skippedOther,
				unverified: 0,
			} satisfies Skipped,
		};
	};

	list = async (ownerId: number, page: number, limit: number) => {
		const db = getDb();
		const rows = await db
			.select()
			.from(mailMessages)
			.where(eq(mailMessages.ownerId, ownerId))
			.orderBy(desc(mailMessages.createdAt))
			.limit(limit)
			.offset((page - 1) * limit);
		const [totalRow] = await db
			.select({ n: count() })
			.from(mailMessages)
			.where(eq(mailMessages.ownerId, ownerId));
		const counts = await this.countsFor(rows.map((r) => r.id));
		return {
			items: rows.map((r) => this.shape(r, counts.get(r.id) ?? {})),
			page,
			limit,
			total: Number(totalRow?.n ?? 0),
		};
	};

	/** @info - Another sender's id is a 404, not a 403, so ids cannot be probed. */
	get = async (ownerId: number, id: number) => {
		const db = getDb();
		const [m] = await db
			.select()
			.from(mailMessages)
			.where(and(eq(mailMessages.id, id), eq(mailMessages.ownerId, ownerId)))
			.limit(1);
		if (!m) throwNotFoundError(MailMessages.NOT_FOUND);
		const counts = await this.countsFor([m!.id]);
		const failed = await db
			.select({
				first: users.firstName,
				last: users.lastName,
				reason: mailRecipients.reason,
			})
			.from(mailRecipients)
			.leftJoin(users, eq(users.id, mailRecipients.userId))
			.where(
				and(
					eq(mailRecipients.messageId, m!.id),
					eq(mailRecipients.status, "failed"),
				),
			)
			.limit(200);
		return {
			...this.shape(m!, counts.get(m!.id) ?? {}),
			bodyHtml: m!.bodyHtml,
			failed: failed.map((f) => ({
				userName: `${f.first ?? "Former"} ${f.last ?? "user"}`.trim(),
				reason: f.reason ?? "Could not be sent",
			})),
		};
	};
}
