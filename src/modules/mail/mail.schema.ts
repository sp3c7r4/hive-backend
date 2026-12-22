import { z } from "zod";
import { MAIL_LIMITS } from "./mail.message";

export const audienceSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("community"), slug: z.string().min(1).max(255) }),
	z.object({
		kind: z.literal("course"),
		courseId: z.number().int().positive(),
	}),
	z.object({
		kind: z.literal("selected"),
		/** @info - Omitted: the people may come from any community the sender owns. */
		communitySlug: z.string().min(1).max(255).optional(),
		userIds: z
			.array(z.number().int().positive())
			.min(1)
			.max(MAIL_LIMITS.selectedMax)
			.refine((ids) => new Set(ids).size === ids.length, "Duplicate ids"),
	}),
]);

export const previewSchema = z.object({ audience: audienceSchema });

export const sendSchema = z.object({
	audience: audienceSchema,
	subject: z
		.string()
		.trim()
		.min(MAIL_LIMITS.subjectMin)
		.max(MAIL_LIMITS.subjectMax),
	bodyHtml: z.string().trim().min(1).max(MAIL_LIMITS.bodyMax),
	idempotencyKey: z.string().min(8).max(80),
});

export const listSchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type Audience = z.infer<typeof audienceSchema>;
