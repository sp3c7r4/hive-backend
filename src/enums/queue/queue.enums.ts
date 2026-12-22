export enum QueueNames {
	EMAIL = "hive-email-queue",
	RECEIPT = "hive-receipt",
	SUBSCRIPTION_EXPIRY = "hive-subscription-expiry-queue",
	CERTIFICATE = "hive-certificate",
	LESSON_CHUNK = "hive-lesson-chunk",
	GRADING = "hive-grading",
	LIVE_RECORDING = "hive-live-recording",
	MEDIA = "hive-media",
	FORMS_PURGE = "hive-forms-purge",
}

export enum JobNames {
	SEND_EMAIL = "send-email-job",
	GENERATE_CERTIFICATE = "generate-certificate-job",
	EMBED_LESSON = "embed-lesson-job",
	GRADE_SUBMISSION = "grade-submission-job",
	POLL_LIVE_RECORDINGS = "poll-live-recordings-job",
	DRIVE_INGEST = "drive_ingest",
}

export enum EmailJobNames {
	WELCOME = "welcome",
	RESET_PASSWORD = "reset-password",
	VERIFY_EMAIL = "verify-email",
	VERIFY_OTP = "verify-otp",
	CHILD_LINKED = "child-linked",
	ENROLLMENT_CONFIRMED = "enrollment-confirmed",
	CERTIFICATE_ISSUED = "certificate-issued",
	COMMUNITY_INVITE = "community-invite",
	MEMBERSHIP_APPROVED = "membership-approved",
	ASSIGNMENT_GRADED = "assignment-graded",
	WITHDRAWAL_PROCESSED = "withdrawal-processed",
	BLOG_PUBLISHED = "blog-published",
	FORM_RESPONSE = "form-response",
	FORM_EDIT_LINK = "form-edit-link",
	LIVE_SESSION_INVITE = "live-session-invite",
	INSTRUCTOR_MESSAGE = "instructor-message",
}
