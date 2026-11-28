import { z } from "zod";

export const tutorChatParamsSchema = z.object({
	courseId: z.coerce.number().int().positive("Invalid course id."),
});

export const tutorChatSchema = z.object({
	/** @info - Current lesson id (progress gate): null = no lesson open */
	lessonId: z.coerce.number().int().positive().optional(),
	/* @info - Length is not a quality bar: "Hi", "why?" and "?" are
	 * legitimate questions and the composer already refuses empty input. Only
	 * emptiness is rejected here, and only because this is the API boundary. */
	question: z
		.string()
		.trim()
		.min(1, "Ask a question first.")
		.max(1000, "Question is too long."),
	/* @info - The last few turns, so "explain that again" and "question 2" mean
	 * something. Six is a few exchanges, and each turn is short enough that the
	 * prompt stays cheap. */
	history: z
		.array(
			z.object({
				role: z.enum(["user", "assistant"]),
				content: z.string().min(1).max(2000),
			}),
		)
		.max(6)
		.optional(),
});

export type TutorChatInput = z.infer<typeof tutorChatSchema>;

export type TutorHistoryTurn = NonNullable<TutorChatInput["history"]>[number];
