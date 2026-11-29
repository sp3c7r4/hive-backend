export const QuizMessages = {
	SUBMITTED: "Quiz submitted successfully",
	NO_QUESTIONS: "No quiz questions found for this lesson",
	NOT_FOUND: "Quiz question not found",
	CREATED: "Quiz question created successfully",
	UPDATED: "Quiz question updated successfully",
	DELETED: "Quiz question deleted successfully",
	/* @info - Ownership failure. Deliberately one message for every resource: the
	 * caller is told they do not own it, not whether the id exists. */
	FORBIDDEN: "You can only access quiz content in your own courses",

	/* @info - Assessment attempt policy. `NOT_ASSESSMENT` is a bad request rather
	 * than a 404: the lesson exists and the caller may read it, it is simply not
	 * the kind of lesson this endpoint acts on. */
	NOT_ASSESSMENT: "This lesson is not an assessment",
	/* @info - A student attempting a course they are not enrolled in. */
	NOT_ENROLLED: "You must be enrolled in this course to take this assessment",
	/* @info - Success messages for the assessment endpoints. The attempt-policy keys
	 * below are the refusals. */
	ASSESSMENT_STARTED: "Assessment started successfully",
	ASSESSMENT_FETCHED: "Assessment session fetched successfully",
	ATTEMPT_SAVED: "Answer saved successfully",
	ATTEMPT_SUBMITTED: "This assessment has already been submitted",
	ATTEMPT_EXPIRED: "Time is up for this assessment",
	ATTEMPT_NOT_STARTED: "This assessment has not been started",
	/* @info - The question lock. The message names the way out on purpose: the
	 * instructor is stuck until they do it, and resetting the attempts is the only
	 * thing that lifts the lock. */
	ASSESSMENT_LOCKED:
		"Questions cannot be changed once students have started this assessment. Open the Leaderboard tab and use Reset attempt for each student first.",
	ATTEMPT_RESET: "Attempt reset successfully",
};

/**
 * @info - Import a lesson's questions from a file. The messages name what the
 * instructor can change: the file, the row or the column, never the parser.
 */
export const QuizImportMessages = {
	NO_ROWS: "The file has no question rows",
	TOO_LARGE: "The file is larger than 2 MB",
	TOO_MANY_ROWS: "A file can hold at most 500 questions",
	WRONG_FILE_TYPE: "Upload a CSV or XLSX file",
	NO_FILE: "Choose a CSV or XLSX file to upload",
	BAD_FORMAT: "format must be csv or xlsx",
	/* @info - The controller prefixes "N question(s)", so these must not repeat the noun. */
	PREVIEWED: "ready to import",
	IMPORTED: "imported successfully",
	/* @info - One sentence for a file that has several bad rows; the list itself
	 * travels beside it. */
	ROWS_FAILED: (count: number) =>
		count === 1 ? "1 row could not be read" : `${count} rows could not be read`,
};
