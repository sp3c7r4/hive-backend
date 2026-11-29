export const CommunityMessages = {
	NOT_FOUND: "Community not found",
	DELETED: "Community deleted",
	CREATED: "Community created",
	/* @info - Cleaned content can come out empty (a body that was only a script tag). Saying
	 * so beats storing a post nobody can see. */
	POST_EMPTY: "Add some text or an image before posting",
	COMMENT_EMPTY: "Add some text before commenting",
	/* @info - The number matches BULK_INVITE_DAILY_LIMIT in community-member.service.ts;
	 *         they are read together or the message lies. */
	INVITE_CAP_REACHED:
		"This community has reached its daily limit of 200 invitations. Try again tomorrow",
	INVITE_FILE_MISSING: "Choose a file to import",
	INVITE_FILE_TYPE: "Upload a .txt, .csv or .xlsx file",
	INVITE_FILE_EMPTY: "That file has no email addresses in it",
	INVITE_FILE_TOO_MANY: "Send at most 200 invitations at a time",
};
