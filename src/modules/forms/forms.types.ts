/* @info - The shape of `forms.definition` and of a stored answer. Mirrored by hand in
 * hive-frontend/src/types/forms.ts. */

export const FIELD_TYPES = [
	"short_text",
	"long_text",
	"multiple_choice",
	"checkboxes",
	"dropdown",
	"linear_scale",
	"date",
	"email",
	"phone",
	"file_upload",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const CHOICE_TYPES: FieldType[] = [
	"multiple_choice",
	"checkboxes",
	"dropdown",
];

export interface FormOption {
	id: string;
	label: string;
	archived?: boolean;
	archivedAtVersion?: number;
}

export interface FormField {
	id: string;
	type: FieldType;
	label: string;
	helpText?: string;
	required: boolean;
	archived?: boolean;
	/** @info - Form version in which the field first existed; set by the server. */
	addedAtVersion: number;
	/** @info - Form version in which `required` last became true; set by the server. */
	requiredSinceVersion?: number;
	options?: FormOption[];
	allowOther?: boolean;
	scale?: { min: number; max: number; minLabel?: string; maxLabel?: string };
	/** @info - file_upload only. Config applies to new submits; old answers stay as stored. */
	files?: { kinds: ("pdf" | "image")[]; max: number };
}

export interface FormSection {
	id: string;
	title: string;
	description?: string;
	fields: FormField[];
}

export interface FormDefinition {
	sections: FormSection[];
	/** @info - Fields the instructor removed. Server owned: the client never sends it, and an id
	 * in here can never come back, so old answers keep a column to land in. */
	archivedFields?: FormField[];
}

export type AnswerValue =
	| string
	| number
	| { id: string }
	| { other: string }
	| { ids: string[]; other?: string }
	| { files: { id: string; name?: string; size?: number; type?: string }[] };

export type Answers = Record<string, AnswerValue>;

export const LIMITS = {
	sections: 20,
	activeFields: 50,
	options: 30,
	label: 300,
	shortText: 500,
	longText: 5000,
	other: 500,
	email: 254,
	phone: 30,
	formsPerOwner: 20,
	responsesPerForm: 2000,
	bodyBytes: 1024 * 1024,
	editDays: 7,
	editLinkEmailsPerAddressPerDay: 3,
	editLinkEmailsPerFormPerHour: 50,
	/** @info - One instructor's forms together, so 20 forms cannot become a bulk mailer. */
	editLinkEmailsPerOwnerPerDay: 200,
	editReadBodyBytes: 4 * 1024,
	perIpPerFormPerHour: 100,
	perIpPerHour: 300,
	instantEmailsPerHour: 10,
	/* @info - File upload question (spec 2026-12-10). */
	fileBytes: 5 * 1024 * 1024,
	responseFileBytes: 15 * 1024 * 1024,
	formFileBytes: 500 * 1024 * 1024,
	ownerFileBytes: 5 * 1024 * 1024 * 1024,
	maxFilesPerField: 5,
	filePresignsPerFormPerHour: 300,
	pendingFilesPerForm: 500,
	presignSeconds: 300,
	linkSeconds: 300,
	confirmWindowMinutes: 15,
	/* @info - A presigned PUT outlives its row by this much; see dispose() in forms.files.service.ts. */
	stagingGraceSeconds: 60,
	unattachedHours: 24,
	presignBodyBytes: 4 * 1024,
} as const;

/**
 * @info - D6: type changes that keep the stored answer shape, so old answers stay valid and the
 * change applies in place. Anything else on a field with answers is archive and replace.
 */
const SAME_SHAPE: Partial<Record<FieldType, FieldType[]>> = {
	multiple_choice: ["dropdown"],
	dropdown: ["multiple_choice"],
	short_text: ["long_text"],
	long_text: ["short_text"],
	email: ["short_text", "long_text"],
	phone: ["short_text", "long_text"],
};

export const sameShape = (from: FieldType, to: FieldType) =>
	from === to || (SAME_SHAPE[from]?.includes(to) ?? false);
