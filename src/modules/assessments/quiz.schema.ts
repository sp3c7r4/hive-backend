import { z } from "zod";
import { QuizQuestionType } from "@/enums";

export const quizSubmissionSchema = z.object({
	lessonId: z.number().int(),
	answers: z
		.array(
			z.object({
				questionId: z.number().int(),
				selectedAnswer: z.string(),
			}),
		)
		.min(1, "At least one answer is required"),
});

export const createQuizQuestionSchema = z.object({
	/** @info - Optional: the controller injects it from the URL param */
	lessonId: z.number().int().optional(),
	type: z
		.enum(Object.values(QuizQuestionType) as [string, ...string[]])
		.default("multiple"),
	text: z.string().min(1),
	options: z.array(z.string()).optional(),
	correctAnswer: z.string().min(1),
	/* @info - Nullable on purpose: PATCH omits absent keys, so `undefined` means
	 * "leave it alone" and there would otherwise be no way to REMOVE an explanation
	 * once a question has one. The form sends null when the field is emptied. */
	explanation: z.string().nullable().optional(),
	points: z.number().int().default(1),
	/* @info - Optional, not default 0: the service puts a new question last, and a
	 * default here made "not sent" look like "first", which is what put every new
	 * question in second place. An explicit value is still honoured. */
	sortOrder: z.number().int().optional(),
});

export const updateQuizQuestionSchema = createQuizQuestionSchema
	.omit({ lessonId: true })
	.partial();

/**
 * @info - Autosave writes one answer at a time, so it carries only the question
 *         being answered. `lessonId` rather than a path param because the client
 *         already has it from the session call, and the pair is what the
 *         once-only rule is enforced against.
 */
export const assessmentAutosaveSchema = z.object({
	lessonId: z.number().int(),
	questionId: z.number().int(),
	selectedAnswer: z.string().max(500),
});

/** @info - Which student's attempt to reset. */
export const assessmentResetSchema = z.object({
	userId: z.number().int(),
});
