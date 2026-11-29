export const BlogMessages = {
	NOT_FOUND: "Post not found.",
	CREATED: "Post created",
	UPDATED: "Post updated",
	DELETED: "Post deleted",
	/* @info - Returned as a field map (`{ "slug": ... }`) so the editor can put it under the
	 * field, which is where the admin can act on it. */
	SLUG_TAKEN: "That slug is already in use.",
	SLUG_LOCKED: "The slug cannot change after publishing.",
};

/** @info - A 400 the editor renders under one field rather than as a banner. */
export class BlogFieldError extends Error {
	constructor(
		readonly field: "slug",
		message: string,
	) {
		super(message);
		this.name = "BlogFieldError";
	}
}
