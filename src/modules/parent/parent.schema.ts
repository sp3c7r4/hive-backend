import { z } from "zod";

/* @info - Dates arrive as ISO calendar days (YYYY-MM-DD). Parsed with Date.parse rather than
 * an ISO timestamp so a timezone cannot move a birth date across a birthday. */
const isoDate = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), {
		message: "That is not a real date",
	});

export const createChildSchema = z.object({
	firstName: z.string().trim().min(1).max(120),
	lastName: z.string().trim().min(1).max(120),
	dateOfBirth: isoDate,
	/* @info - Stored lowercase by the service; the unique index is on lower(username). */
	username: z
		.string()
		.trim()
		.min(3)
		.max(40)
		.regex(
			/^[a-zA-Z0-9._-]+$/,
			"Letters, numbers, dot, dash and underscore only",
		),
	relationship: z.string().trim().min(1).max(30),
	password: z.string().min(8).max(128),
});

export const resetChildPasswordSchema = z.object({
	password: z.string().min(8).max(128),
});

export type CreateChildInput = z.infer<typeof createChildSchema>;
export type ResetChildPasswordInput = z.infer<typeof resetChildPasswordSchema>;
