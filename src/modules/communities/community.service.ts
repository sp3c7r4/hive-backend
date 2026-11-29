import { and, count, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { RelationalRepository } from "@/bases";
import { getDb } from "@/db/postgres.db";
import { withPresignedUrl, withTransaction } from "@/helpers";
import { sanitizeRichText } from "@/helpers/sanitize-html.helper";
import {
	throwBadRequestError,
	throwForbiddenError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import { courses } from "@/modules/courses/course.model";
import { enrollments } from "@/modules/enrollments/enrollment.model";
import { courseEnrollmentCount } from "@/modules/enrollments/enrollment-count";
import { conversations } from "@/modules/messaging/message.model";
import { MessagingRepository } from "@/modules/messaging/messaging.repository";
import { payments } from "@/modules/payment/payment.model";
import { users } from "@/modules/user/user.model";
import { PaginationService } from "@/services/pagination.service";
import { serviceLogger } from "@/utils";
import { CommunityMessages } from "./community.message";
import type { NewCommunity } from "./community.model";
import { communities, communityMembers } from "./community.model";
import { CommunityRepository } from "./community.repository";
import {
	countActiveMembers,
	memberPreviews,
	withActiveMemberCount,
} from "./community-member-count";
import { publishableCommunitiesWhere } from "./community-publish-target";

/** @info - Map drizzle's camelCase timestamps to the API contract (handles both raw
 *          rows with camelCase `createdAt` and legacy snake_case rows) */
export const toCommunityDto = <T extends Record<string, any>>(community: T) => {
	const { created_at, updated_at, ...rest } = community;
	return {
		...rest,
		createdAt: created_at ?? rest.createdAt ?? null,
		updatedAt: updated_at ?? rest.updatedAt ?? null,
	};
};

export class CommunityService {
	private static instance: CommunityService;
	private repo: CommunityRepository;

	/** @info - Services */
	private paginationService: PaginationService<typeof communities>;

	/** @info - Utilities */
	private readonly log = serviceLogger("Community");

	static getInstance(): CommunityService {
		if (!this.instance) this.instance = new CommunityService();
		return this.instance;
	}

	private constructor() {
		this.repo = CommunityRepository.getInstance();
		this.paginationService = new PaginationService(communities);
	}

	/* @info - The community description is rendered as HTML (community/RichTextView) and the
	 * controllers pass the raw JSON body, so it is cleaned here, where it is written. */
	private _cleanDescription = (
		description: string | null | undefined,
	): string | null | undefined =>
		typeof description === "string"
			? sanitizeRichText(description)
			: description;

	create = async (authData: IAuthData, data: NewCommunity) => {
		const db = getDb();
		const slug = await this._uniqueSlug(data.name, authData.id);

		const createdCommunity = await withTransaction(async (tx) => {
			const communityRepo = new RelationalRepository(communities, tx);
			const communityMembersRepo = new RelationalRepository(
				communityMembers,
				tx,
			);

			const community = await communityRepo.create({
				...data,
				description: this._cleanDescription(data.description),
				slug,
				ownerId: authData.id,
				memberCount: 1,
			} as any);

			/* Auto-add the creator as the owner member */
			const existing = await db
				.select({ id: communityMembers.id })
				.from(communityMembers)
				.where(
					and(
						eq(communityMembers.communityId, community!.id),
						eq(communityMembers.userId, authData.id),
					),
				)
				.limit(1);

			if (existing.length === 0) {
				await communityMembersRepo.create({
					communityId: community!.id,
					userId: authData.id,
					role: "instructor" as any,
					memberRole: "owner" as any,
					status: "active" as any,
				});
			}

			return community;
		});

		return toCommunityDto(withPresignedUrl(createdCommunity, "coverImageUrl"));
	};

	/** @info - Any community mutation requires the owner or a platform admin. */
	private assertOwnerOrAdmin = (community: any, authData?: IAuthData) => {
		const isOwner = Number(community.ownerId) === Number(authData?.id);
		const isAdmin =
			Array.isArray(authData?.roles) &&
			(authData as any).roles.includes("admin");
		if (!isOwner && !isAdmin) {
			throwForbiddenError(
				"You don't have permission to modify this community.",
			);
		}
	};

	getById = async (id: number) => {
		const row = await this.repo.findById(id);
		/* @info - Counted from community_members, not from the dead member_count column. */
		return row ? await withActiveMemberCount(row as any) : row;
	};

	getBySlug = async (slug: string, authData?: IAuthData) => {
		/* includeDeleted: owners must be able to open their archived communities */
		const community = await this.repo.findOne(
			eq(this.repo.getModel().slug as any, slug),
			{ includeDeleted: true },
		);
		if (!community) throwNotFoundError(CommunityMessages.NOT_FOUND);

		/* Archived communities are only visible to their owner */
		if (
			(community as any).deletedAt &&
			(community as any).ownerId !== authData?.id
		) {
			throwNotFoundError(CommunityMessages.NOT_FOUND);
		}

		const db = getDb();
		const [owner] = await db
			.select({
				firstName: users.firstName,
				lastName: users.lastName,
				avatarUrl: users.avatarUrl,
			})
			.from(users)
			.where(eq(users.id, community!.ownerId))
			.limit(1);

		/* @info - Real membership state for the authenticated visitor (join page) */
		let membership: "active" | "pending" | "none" = "none";
		let memberRole: string | null = null;
		if (authData?.id) {
			const [member] = await db
				.select({
					status: communityMembers.status,
					memberRole: communityMembers.memberRole,
				})
				.from(communityMembers)
				.where(
					and(
						eq(communityMembers.communityId, community!.id),
						eq(communityMembers.userId, Number(authData.id)),
					),
				)
				.limit(1);
			membership = member
				? member.status === "pending"
					? "pending"
					: "active"
				: "none";
			memberRole = member?.memberRole ?? null;
		}

		/* @info - Counted from community_members, not from the dead member_count column. */
		const counted = await withActiveMemberCount(community as any);

		return {
			...toCommunityDto(withPresignedUrl(counted as any, "coverImageUrl")),
			owner: owner
				? {
						name: `${owner.firstName ?? ""} ${owner.lastName ?? ""}`.trim(),
						avatarUrl: owner.avatarUrl
							? withPresignedUrl(owner, "avatarUrl").avatarUrl
							: null,
					}
				: null,
			membership,
			memberRole,
		};
	};

	list = async (params?: {
		page?: number;
		limit?: number;
		userId?: number;
		scope?: "mine" | "owned";
	}) => {
		const db = getDb();

		let where: any;
		if (params?.scope === "owned" && params.userId) {
			/* Owned only — used by the instructor Members filter dropdown (excludes joined-only) */
			where = and(
				eq(communities.ownerId, params.userId),
				isNull(communities.deletedAt),
			);
		} else if (params?.scope === "mine" && params.userId) {
			/* My Communities: owned OR actively a member of. Owner's archived ones included.
			 * The rule itself lives in community-publish-target so the course create and
			 * move paths enforce exactly the set this listing offers as publish targets. */
			where = publishableCommunitiesWhere(db, params.userId);
		} else {
			/* Explore: public + live communities only */
			where = and(
				isNull(communities.deletedAt),
				eq(communities.visibility, "public"),
			);
		}

		const result = await this.paginationService.paginate({
			page: params?.page ?? 1,
			limit: params?.limit ?? 20,
			where,
		});

		/* @info - One query for the whole page, counted from community_members. */
		const ids = result.data.map((c: any) => Number(c.id));
		const counts = await countActiveMembers(ids);
		/* @info - courses.course_count is maintained by the app, so a community
		 * seeded straight into SQL keeps claiming zero. Count the published rows
		 * instead: same page, one query. */
		const courseRows = ids.length
			? await db
					.select({
						communityId: courses.communityId,
						total: sql<number>`count(*)::int`,
					})
					.from(courses)
					.where(
						and(
							inArray(courses.communityId, ids),
							isNull(courses.deletedAt),
							eq(courses.status, "published"),
						),
					)
					.groupBy(courses.communityId)
			: [];
		const courseCounts = new Map(
			courseRows.map((row) => [Number(row.communityId), Number(row.total)]),
		);
		/* @info - The faces beside "128 members": two active members per community,
		 * so a card proves the community is alive without a second request. */
		const faces = await memberPreviews(ids);

		return {
			...result,
			data: result.data.map((c: any) =>
				toCommunityDto(
					withPresignedUrl(
						{
							...c,
							memberCount: counts.get(Number(c.id)) ?? 0,
							courseCount: courseCounts.get(Number(c.id)) ?? 0,
							memberPreview: faces.get(Number(c.id)) ?? [],
						},
						"coverImageUrl",
					),
				),
			),
		};
	};

	update = async (
		id: number,
		data: Partial<NewCommunity>,
		authData?: IAuthData,
	) => {
		const community = await this.repo.findById(id);
		if (!community) throwNotFoundError(CommunityMessages.NOT_FOUND);
		this.assertOwnerOrAdmin(community as any, authData);
		const updated = await this.repo.update(id, {
			...data,
			description: this._cleanDescription(data.description),
		} as any);
		if (!updated) throwNotFoundError(CommunityMessages.NOT_FOUND);

		/* @info - The community chat is named after the community: keep it in step
		 *         or members keep seeing the old name in Messages forever. */
		if (typeof data.name === "string" && data.name !== community?.name) {
			await MessagingRepository.getInstance().updateCommunityConversationTitle(
				id,
				data.name,
			);
		}

		return toCommunityDto(withPresignedUrl(updated!, "coverImageUrl"));
	};

	delete = async (
		id: number,
		permanent = false,
		authData?: IAuthData,
	): Promise<void> => {
		/* @info - Guard BEFORE mutating: a blocked caller must not soft-delete */
		const community = await this.repo.findById(id, { includeDeleted: true });
		if (!community) throwNotFoundError(CommunityMessages.NOT_FOUND);
		this.assertOwnerOrAdmin(community as any, authData);

		if (!permanent) {
			const soft = await this.repo.softDelete(id);
			if (!soft) throwNotFoundError(CommunityMessages.NOT_FOUND);
			this.log.info(`Community ${id} soft-deleted`);
			return;
		}

		/* Permanent delete — DB cascades members/invites/feed. Courses are
		 * deleted first in the same transaction; money-relevant payments and
		 * any enrollment history block the operation. Payment rows themselves
		 * use ON DELETE SET NULL, so surviving rows are nulled, never deleted. */
		const db = getDb();

		/* Enrollment history guard: any enrollment under any of the
		 * community's courses blocks permanent delete. */
		const [enrollmentRows] = await db
			.select({ value: count() })
			.from(enrollments)
			.innerJoin(courses, eq(courses.id, enrollments.courseId))
			.where(eq(courses.communityId, id));
		if (Number(enrollmentRows?.value ?? 0) > 0) {
			throwBadRequestError(
				"Cannot permanently delete this community: enrollment history exists.",
			);
		}

		/* Money guard: block on any money-relevant payment (success / pending /
		 * refunded) that references the community directly or one of its
		 * courses. Terminal non-money states (failed) do not block. */
		const blockingStatuses = ["success", "pending", "refunded"];
		const communityCourseIds = db
			.select({ id: courses.id })
			.from(courses)
			.where(eq(courses.communityId, id));
		const [paymentRows] = await db
			.select({ value: count() })
			.from(payments)
			.where(
				and(
					or(
						eq(payments.communityId, id),
						inArray(payments.courseId, communityCourseIds),
					),
					inArray(payments.status, blockingStatuses as any),
				),
			);
		if (Number(paymentRows?.value ?? 0) > 0) {
			throwBadRequestError(
				"Cannot permanently delete this community: payment records exist.",
			);
		}

		/* Delete the community's courses first, then the community, atomically.
		 * Course deletion cascades to modules/lessons/enrollment rows (if any
		 * non-money leftovers exist) and nulls course references on payments.
		 * The community chat goes with them — a conversation pointing at a
		 * community that no longer exists is a dangling row nothing can reach
		 * (messages + participants cascade by FK). */
		await withTransaction(async (tx) => {
			await tx.delete(courses).where(eq(courses.communityId, id));
			await tx.delete(conversations).where(eq(conversations.communityId, id));
			await tx.delete(communities).where(eq(communities.id, id));
		});
		this.log.info(`Community ${id} permanently deleted`);
	};

	restore = async (id: number, authData?: IAuthData) => {
		const community = await this.repo.findById(id, { includeDeleted: true });
		if (!community) throwNotFoundError(CommunityMessages.NOT_FOUND);
		this.assertOwnerOrAdmin(community as any, authData);
		const updated = await this.repo.update(id, { deletedAt: null } as any, {
			includeDeleted: true,
		});
		if (!updated) throwNotFoundError(CommunityMessages.NOT_FOUND);
		this.log.info(`Community ${id} unarchived`);
		return toCommunityDto(withPresignedUrl(community!, "coverImageUrl"));
	};

	/* Analytics */

	analytics = async (slug: string, params?: { from?: string; to?: string }) => {
		const db = getDb();

		/* Find community by slug first */
		const community = await this.repo.findOne(
			eq(this.repo.getModel().slug as any, slug),
		);
		if (!community) throwNotFoundError(CommunityMessages.NOT_FOUND);

		/* Course enrollments per course */
		const courseEnrollments = await db
			.select({
				courseId: courses.id,
				courseTitle: courses.title,
				count: count(enrollments.id),
			})
			.from(courses)
			.leftJoin(enrollments, eq(enrollments.courseId, courses.id))
			.where(eq(courses.communityId, community!.id))
			.groupBy(courses.id, courses.title);

		/* Active members (enrollments in community courses) */
		const activeResult = await db
			.select({ value: count(enrollments.id) })
			.from(enrollments)
			.innerJoin(courses, eq(enrollments.courseId, courses.id))
			.where(eq(courses.communityId, community!.id));
		const activeMembers = Number(activeResult[0]?.value ?? 0);

		/* Revenue: the real paid enrolment count per course, not the dead counter column. */
		const revResult = await db
			.select({
				rev: sql<number>`COALESCE(SUM(${courses.price} * ${courseEnrollmentCount()}), 0)`,
			})
			.from(courses)
			.where(eq(courses.communityId, community!.id));
		const revenue = Number(revResult[0]?.rev ?? 0);

		return {
			community: {
				id: community!.id,
				name: community!.name,
				slug: community!.slug,
			},
			courseEnrollments,
			activeMembers,
			revenue,
		};
	};

	private _slugify = (name: string, ownerId: number): string => {
		const base = name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "");
		const suffix = ownerId.toString(36).slice(-4);
		return `${base}-${suffix}`;
	};

	private _uniqueSlug = async (
		name: string,
		ownerId: number,
	): Promise<string> => {
		const base = this._slugify(name, ownerId);

		/* Check if slug already exists */
		const existing = await this.repo.findOne(
			eq(this.repo.getModel().slug as any, base),
		);
		if (!existing) return base;

		/* Collision — append a random 4-char suffix until unique */
		for (let i = 0; i < 5; i++) {
			const rand = Math.random().toString(36).slice(2, 6);
			const candidate = `${base}-${rand}`;
			const dup = await this.repo.findOne(
				eq(this.repo.getModel().slug as any, candidate),
			);
			if (!dup) return candidate;
		}

		/* Extremely unlikely — fallback to timestamp */
		return `${base}-${Date.now().toString(36)}`;
	};
}
