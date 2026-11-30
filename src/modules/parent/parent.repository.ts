import { and, eq, inArray } from "drizzle-orm";
import { RelationalRepository } from "@/bases";
import { users } from "@/modules/user/user.model";
import { user_roles } from "@/modules/user/user-role.model";
import { parentChildLinks, parentProfiles } from "./parent.model";

export class ParentRepository extends RelationalRepository<
	typeof parentChildLinks
> {
	private static instance: ParentRepository;

	static getInstance(): ParentRepository {
		if (!this.instance) this.instance = new ParentRepository();
		return this.instance;
	}

	private constructor() {
		super(parentChildLinks);
	}

	/** @info - A live link is pending or active; revoked rows stay for the audit trail. */
	findLiveLink = async (parentId: number, linkId: number) => {
		return this.findOne(
			and(
				eq(parentChildLinks.id, linkId),
				eq(parentChildLinks.parentId, parentId),
				inArray(parentChildLinks.status, ["pending", "active"]),
			) as any,
		);
	};

	listLinksForParent = async (parentId: number) => {
		return this.findMany(
			and(
				eq(parentChildLinks.parentId, parentId),
				eq(parentChildLinks.status, "active"),
			) as any,
		);
	};

	/** @info - Only used to keep parent_profiles in step with a real parent account. */
	ensureParentProfile = async (userId: number) => {
		const existing = await this._db
			.select({ id: parentProfiles.id })
			.from(parentProfiles)
			.where(eq(parentProfiles.userId, userId))
			.limit(1);
		if (existing.length === 0) {
			await this._db.insert(parentProfiles).values({ userId });
		}
	};

	findUserByUsername = async (username: string) => {
		return this._db
			.select()
			.from(users)
			.where(eq(users.username, username.toLowerCase()))
			.limit(1);
	};

	findStudentRole = async (userId: number) => {
		return this._db
			.select({ role: user_roles.role })
			.from(user_roles)
			.where(eq(user_roles.userId, userId))
			.limit(1);
	};
}
