export const FormMessages = {
	NOT_FOUND: "Form not found.",
	CAP_REACHED:
		"You have reached the limit of 20 forms. Delete one to create another.",
	STALE_VERSION: "This form changed in another tab. Reload to continue.",
	TYPE_LOCKED:
		"This question already has answers, so this type change needs a replacement question. Reload the builder and try again.",
	SCALE_LOCKED:
		"This scale already has answers, so its range change needs a replacement question. Reload the builder and try again.",
	SAVE_FAILED: "We could not save the response. Try again in a moment.",
	EDIT_NOT_FOUND:
		"This edit link is not valid. It may have expired, or the form is no longer open.",
	ID_REUSED:
		"A removed question cannot be added back. Add a new question instead.",
	NOTHING_TO_PUBLISH: "Add at least one question before publishing.",
	CLOSED: "This form is closed.",
	FULL: "This form is no longer accepting responses.",
	TOO_MANY_REQUESTS: "Too many submissions. Try again later.",
	REQUIRED: "This question is required.",
	INVALID: "This answer is not valid.",
	FILE_INVALID:
		"One of the files is no longer available. Remove it and upload it again.",
	FILE_TYPE_NOT_ALLOWED: "That file type is not allowed for this question.",
	FILE_QUESTION_UNKNOWN: "This question does not take files.",
	FILES_TOO_LARGE: "These files are too large together. The limit is 15 MB.",
	UPLOAD_INCOMPLETE: "The upload did not finish. Try again.",
	FILE_NOT_ALLOWED: "That file could not be read as a PDF or an image.",
	STORAGE_FULL:
		"This form cannot take more files right now. Tell the person who sent it to you.",
	TOO_MANY_UPLOADS:
		"Too many uploads from this connection. Try again in a few minutes.",
	FILE_NOT_FOUND: "That file is not available. It may have been deleted.",
} as const;

/** @info - A 400 that names the offending question(s), as `{ [fieldId]: message }`, the same
 * shape Zod errors take, so the form renders each one under its field. */
export class FormFieldErrors extends Error {
	constructor(readonly fields: Record<string, string>) {
		super("Form field errors");
		this.name = "FormFieldErrors";
	}
}

/** @info - A rule broken by a structurally bad definition (limits, duplicate ids). */
export class FormDefinitionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FormDefinitionError";
	}
}
