import { withPresignedUrl } from "@/helpers/storage.helper";

/** @info - Wire shapes for conversation + message DTOs (API responses). */

type ConversationRow = {
	id: number;
	type: string;
	title: string | null;
	communityId: number | null;
	communitySlug?: string | null;
	coverImageUrl?: string | null;
	lastMessageAt: Date | null;
	createdAt: Date | null;
	myLastReadAt?: Date | null;
	/** @info - Set when the caller hid this chat (left_at); drives the DTO's `hidden`. */
	myLeftAt?: Date | null;
	peerLastReadAt?: Date | null;
	peerId?: number | null;
	peerFirstName?: string;
	peerLastName?: string;
	peerEmail?: string | null;
	peerAvatarUrl?: string | null;
	lastMessage: any;
	unreadCount: number;
};

type MessageRow = {
	id: number;
	conversationId: number;
	senderId: number;
	type: string;
	content: string | null;
	attachmentUrl: string | null;
	durationMs: number | null;
	readAt: Date | null;
	createdAt: Date | null;
	deletedAt: Date | null;
	senderFirstName?: string;
	senderLastName?: string;
	senderEmail?: string;
	senderAvatarUrl?: string | null;
	deletedByFirstName?: string | null;
	deletedByLastName?: string | null;
	deletedByEmail?: string | null;
};

const toPeerDto = (row: ConversationRow) =>
	withPresignedUrl(
		{
			id: row.peerId!,
			firstName: row.peerFirstName ?? "",
			lastName: row.peerLastName ?? "",
			email: row.peerEmail ?? "",
			avatarUrl: row.peerAvatarUrl ?? null,
		},
		"avatarUrl",
	);

/**
 * @info - `hidden` is opt-in: the FE asks for it (GET /conversations?includeHidden=1)
 *          where it draws the Communities tab, so the default list payload keeps
 *          the shape every other consumer already reads. Hidden = I left/cleared
 *          this chat (left_at on my participant row).
 */
export const toConversationDto = (
	row: ConversationRow,
	options?: { includeHidden?: boolean },
) => ({
	id: row.id,
	type: row.type,
	title: row.title,
	communityId: row.communityId ?? null,
	communitySlug: row.communitySlug ?? null,
	avatarUrl: row.type === "group"
		? row.coverImageUrl
			? withPresignedUrl({ coverImageUrl: row.coverImageUrl }, "coverImageUrl").coverImageUrl
			: null
		: null,
	lastMessageAt: row.lastMessageAt,
	createdAt: row.createdAt,
	unreadCount: row.unreadCount,
	...(options?.includeHidden ? { hidden: !!row.myLeftAt } : {}),
	peerLastReadAt: row.peerLastReadAt ?? null,
	peer: row.type === "group" ? null : toPeerDto(row),
	lastMessage: row.lastMessage
		? {
				id: row.lastMessage.id,
				type: row.lastMessage.type,
				content: row.lastMessage.content,
				deletedAt: row.lastMessage.deletedAt ?? null,
				attachmentUrl: row.lastMessage.attachmentUrl
					? withPresignedUrl({ attachmentUrl: row.lastMessage.attachmentUrl }, "attachmentUrl")
							.attachmentUrl
					: null,
				senderId: row.lastMessage.senderId,
				createdAt: row.lastMessage.createdAt,
			}
		: null,
});

export const toMessageDto = (m: any) => ({
	id: m.id,
	conversationId: m.conversationId,
	senderId: m.senderId,
	type: m.type,
	content: m.content,
	attachmentUrl: m.attachmentUrl
		? withPresignedUrl({ attachmentUrl: m.attachmentUrl }, "attachmentUrl").attachmentUrl
		: null,
	durationMs: m.durationMs ?? null,
	readAt: m.readAt,
	createdAt: m.createdAt,
	deletedAt: m.deletedAt,
	deletedBy: m.deletedBy
		? {
				id: m.deletedBy,
				firstName: m.deletedByFirstName ?? "",
				lastName: m.deletedByLastName ?? "",
				email: m.deletedByEmail ?? "",
			}
		: null,
	sender: m.senderId
		? {
				id: m.senderId,
				firstName: m.senderFirstName,
				lastName: m.senderLastName,
				email: m.senderEmail,
				avatarUrl: m.senderAvatarUrl
					? withPresignedUrl({ avatarUrl: m.senderAvatarUrl }, "avatarUrl").avatarUrl
					: null,
			}
		: undefined,
});

/** @info - Shared media item for the Community Details media tabs. */
export type MediaItemDto = {
	kind: "image" | "document" | "audio" | "link";
	url: string | null;
	fileName: string | null;
	content: string | null;
	durationMs: number | null;
	createdAt: string;
};
