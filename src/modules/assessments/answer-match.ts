import { QuizQuestionType } from "@/enums";

/**
 * @info - The one answer comparison, shared by submit and the expired-attempt
 * re-grade. A true or false answer is compared case-insensitively because both
 * spellings exist in the wild: the import once stored TRUE/FALSE while the student
 * screen always sends lowercase, so an exact match marked correct students wrong.
 * Every other type keeps the exact comparison grading has always used.
 */
export const isAnswerCorrect = (
	question: { type: string; correctAnswer: string },
	selectedAnswer: string | null | undefined,
): boolean => {
	if (question.type === QuizQuestionType.TRUEFALSE) {
		return (
			String(selectedAnswer ?? "")
				.trim()
				.toLowerCase() === question.correctAnswer.trim().toLowerCase()
		);
	}
	return selectedAnswer === question.correctAnswer;
};
