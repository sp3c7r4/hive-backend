export const MailMessages = {
	NOT_YOURS: "You cannot email this audience.",
	NOT_FOUND: "Message not found.",
	COMMUNITY_NOT_FOUND: "Community not found.",
	COURSE_NOT_FOUND: "Course not found.",
	NOBODY: "Nobody in this audience can receive email.",
	EMPTY_BODY: "Write a message before sending.",
	TOO_MANY_RECIPIENTS:
		"A message can go to at most 2,000 people. Send to a course, or select fewer members.",
	DAILY_MESSAGES: "You can send 5 messages in 24 hours. Try again later.",
	DAILY_RECIPIENTS: "You can email 5,000 people in 24 hours. Try again later.",
};

export const MAIL_LIMITS = {
	perMessage: 2000,
	messagesPerDay: 5,
	recipientsPerDay: 5000,
	subjectMin: 3,
	subjectMax: 150,
	bodyMax: 20000,
	selectedMax: 500,
};
