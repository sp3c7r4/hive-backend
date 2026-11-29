import { z } from "zod";

/** @info - `mode` is a literal, not a string: the value never reaches the prompt,
 * the server swaps it for its own sentence, and anything else is a 400. */
export const brainChatSchema = z.object({
	question: z.string().trim().min(1).max(1000),
	courseId: z.number().int().positive().optional(),
	mode: z.literal("draft").optional(),
	/* @info - From the browser, so untrusted. Capped and replayed as messages;
	 * it cannot add a rule. */
	history: z
		.array(
			z.object({
				role: z.enum(["user", "assistant"]),
				content: z.string().min(1).max(2000),
			}),
		)
		.max(8)
		.optional(),
});

export type BrainChatInput = z.infer<typeof brainChatSchema>;
