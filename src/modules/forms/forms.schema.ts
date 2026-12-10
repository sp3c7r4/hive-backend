import { z } from "zod";
import { coverImageUrl } from "@/modules/blog/blog.schema";
import { ALLOWED_MIMES, FILE_KINDS } from "./forms.files";
import { FIELD_TYPES, LIMITS } from "./forms.types";

export const createFormSchema = z.object({
	title: z.string().trim().min(1).max(200),
});

const optionSchema = z.object({
	id: z.string(),
	label: z.string().max(300),
});

const fieldSchema = z.object({
	id: z.string(),
	type: z.enum(FIELD_TYPES),
	label: z.string().max(300),
	helpText: z.string().max(500).optional(),
	required: z.boolean().default(false),
	options: z.array(optionSchema).max(60).optional(),
	allowOther: z.boolean().optional(),
	files: z
		.object({
			kinds: z.array(z.enum(FILE_KINDS)).max(2),
			max: z.number().int(),
		})
		.optional(),
	scale: z
		.object({
			min: z.number().int(),
			max: z.number().int(),
			minLabel: z.string().max(60).optional(),
			maxLabel: z.string().max(60).optional(),
		})
		.optional(),
});

const definitionSchema = z.object({
	sections: z
		.array(
			z.object({
				id: z.string(),
				title: z.string().max(200),
				description: z.string().max(1000).optional(),
				fields: z.array(fieldSchema).max(60),
			}),
		)
		.min(1)
		.max(30),
});

/** @info - Every key but `version` is optional and absent means "leave it alone". Status is
 * not here: publish and unpublish are their own routes (spec D12). */
export const updateFormSchema = z.object({
	version: z.number().int().min(1),
	title: z.string().trim().min(1).max(200).optional(),
	description: z.string().max(5000).nullable().optional(),
	coverImageUrl: coverImageUrl.optional(),
	closesAt: z.string().datetime().nullable().optional(),
	confirmationMessage: z.string().max(1000).nullable().optional(),
	notifyOwner: z.boolean().optional(),
	/* @info - Interactive mode (spec 2026-12-10). Absent means leave it alone. */
	interactive: z.boolean().optional(),
	definition: definitionSchema.optional(),
});

export const submitResponseSchema = z.object({
	version: z.number().int(),
	answers: z.record(z.string(), z.unknown()),
	/** @info - D19: the key derives the edit token, so it must be unguessable (a UUID is 36). */
	idempotencyKey: z.string().min(32).max(80),
	/** @info - The honeypot. Real people never see it, so any value means a bot. */
	hv_ref_x7: z.string().max(200).optional(),
});

/** @info - D19. The token travels in the body, never in a URL, so it never reaches a request log. */
const editToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const editReadSchema = z.object({ token: editToken });

export const editSaveSchema = z.object({
	token: editToken,
	version: z.number().int(),
	answers: z.record(z.string(), z.unknown()),
});

export const listResponsesSchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	limit: z.coerce.number().int().min(1).max(100).default(25),
});

/* @info - File upload presign (spec 2026-12-10). The name is only a label; the type is checked
 * against the question's kinds in the service, and verified against the bytes at confirm. */
export const presignFileSchema = z.object({
	fieldId: z.string().regex(/^[a-z0-9]{12}$/),
	name: z.string().min(1).max(255),
	size: z.number().int().min(1).max(LIMITS.fileBytes),
	type: z.enum(ALLOWED_MIMES),
});
