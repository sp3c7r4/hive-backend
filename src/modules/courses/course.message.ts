export const CourseMessages = {
	NOT_FOUND: "Course not found",
	DELETED: "Course deleted",
	CREATED: "Course created",
	LEADERBOARD_FETCHED: "Leaderboard fetched successfully",
	LEADERBOARD_TOO_MANY:
		"This leaderboard has more than 10,000 students. Export one module at a time.",
};

export const ModuleMessages = {
	NOT_FOUND: "Module not found",
	DELETED: "Module deleted",
	CREATED: "Module created",
	REORDERED: "Modules reordered successfully",
	/* @info - A subset, a duplicate or an id from another course is refused outright:
	 * accepting it would silently drop or reorder part of the list. */
	ORDER_MISMATCH:
		"The order must list every module in this course exactly once.",
	UNLOCK_AT_INVALID: "The unlock date must be a valid date",
};

export const LessonMessages = {
	NOT_PUBLISHED: "This lesson is not published yet",
	MODULE_NOT_OPEN: "This module is not open yet",
	NOT_FOUND: "Lesson not found",
	DELETED: "Lesson deleted",
	CREATED: "Lesson created",
	REORDERED: "Lessons reordered successfully",
	ORDER_MISMATCH:
		"The order must list every lesson in this module exactly once.",
	/* @info - A deleted lesson takes its attempts, sessions, submissions and progress
	 * with it through the cascade, and the lesson row is the only copy of a student's
	 * answers. Once there is work, the delete is refused and the dialog says what is
	 * there, so the counts travel in the message itself. */
	TYPE_LOCKED_AFTER_ATTEMPTS:
		"Students have already practised this lesson, so it cannot become a one-attempt assessment.",
	HAS_STUDENT_WORK: (summary: string) =>
		`This lesson already holds student work (${summary}). Unpublish the lesson instead of deleting it.`,
	LESSON_HAS_STUDENT_WORK: (title: string, summary: string) =>
		`The lesson "${title}" in this module already holds student work (${summary}). Unpublish it instead of deleting the module.`,
};
