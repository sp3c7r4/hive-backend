import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/postgres.db";
import { withPresignedUrl } from "@/helpers/storage.helper";
import { communityMembers } from "./community.model";

/**
 * @info - Real active member counts.
 *
 * `communities.member_count` is written once, as 1, when the community is created and never
 * maintained, so every screen reading it claims a community of 72 has one member. This is
 * the single definition of the real count, so the overview, the listing and the join page
 * cannot drift apart.
 *
 * Pending members do not count. One query per page, over a single table, no joins.
 * See 2026-10-08-counts-locked-curriculum-bulk-invite-design.md.
 */
export const countActiveMembers = async (
	communityIds: number[],
): Promise<Map<number, number>> => {
	const ids = [...new Set(communityIds.filter((id) => Number.isFinite(id)))];
	if (ids.length === 0) return new Map();

	const rows = await getDb()
		.select({
			communityId: communityMembers.communityId,
			total: sql<number>`count(*)::int`,
		})
		.from(communityMembers)
		.where(
			and(
				inArray(communityMembers.communityId, ids),
				eq(communityMembers.status, "active"),
			),
		)
		.groupBy(communityMembers.communityId);

	return new Map(
		rows.map((row) => [Number(row.communityId), Number(row.total)]),
	);
};

/** @info - The same read for one community row, with `memberCount` replaced by the real one. */
export const withActiveMemberCount = async <T extends { id: number }>(
	row: T,
): Promise<T & { memberCount: number }> => {
	const counts = await countActiveMembers([Number(row.id)]);
	return { ...row, memberCount: counts.get(Number(row.id)) ?? 0 };
};

export interface MemberPreview {
	name: string;
	avatarUrl: string | null;
}

/**
 * @info - The faces a listing shows beside "128 members": the first few active
 * members per community, so a card can prove the community exists. One query for
 * the whole page, two rows per community, newest joins last.
 */
export const memberPreviews = async (
	communityIds: number[],
	perCommunity = 2,
): Promise<Map<number, MemberPreview[]>> => {
	const ids = [...new Set(communityIds.filter((id) => Number.isFinite(id)))];
	if (ids.length === 0) return new Map();

	const rows = await getDb().execute<{
		community_id: number;
		first_name: string;
		last_name: string | null;
		avatar_url: string | null;
	}>(sql`
		select community_id, first_name, last_name, avatar_url
		from (
			select m.community_id, u.first_name, u.last_name, u.avatar_url,
				row_number() over (
					partition by m.community_id order by m.joined_at
				) as rn
			from community_members m
			join users u on u.id = m.user_id
			where m.status = 'active'
				and m.community_id in (${sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `,
				)})
		) ranked
		where rn <= ${perCommunity}
	`);

	const previews = new Map<number, MemberPreview[]>();
	for (const row of rows.rows) {
		const id = Number(row.community_id);
		const list = previews.get(id) ?? [];
		list.push({
			name: [row.first_name, row.last_name].filter(Boolean).join(" ").trim(),
			avatarUrl: row.avatar_url
				? withPresignedUrl({ avatarUrl: row.avatar_url }, "avatarUrl").avatarUrl
				: null,
		});
		previews.set(id, list);
	}
	return previews;
};
