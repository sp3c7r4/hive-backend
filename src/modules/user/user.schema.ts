import { z } from "zod";

export const onboardUserSchema = z.object({
	bio: z.string().optional(),

	specializationTags: z.preprocess((val) => {
		if (typeof val === "string") {
			try {
				return JSON.parse(val);
			} catch {
				return val;
			}
		}
		return val;
	}, z.array(z.string()).optional()),

	interestTags: z.preprocess((val) => {
		if (typeof val === "string") {
			try {
				return JSON.parse(val);
			} catch {
				return val;
			}
		}
		return val;
	}, z.array(z.string()).optional()),

	notifications: z.preprocess(
		(val) => {
			if (typeof val === "string") {
				try {
					return JSON.parse(val);
				} catch {
					return val;
				}
			}
			return val;
		},
		z
			.object({
				email: z.boolean().optional(),
				sms: z.boolean().optional(),
				whatsapp: z.boolean().optional(),
				push: z.boolean().optional(),
			})
			.optional(),
	),
});

export const updateUserSchema = z.object({
	firstName: z.string().min(1).optional(),
	lastName: z.string().max(255).optional(),
	phone: z.string().optional(),
	bio: z.string().optional(),
	/** @info - Instructor headline; capped to the users.title column width. */
	title: z.string().max(120).optional(),
	/* @info - Set once. The age rules (a managed account is for a minor, a guardian must be an
	 * adult) are only worth anything if the date cannot be edited later, so the service refuses
	 * a change after it is set and only an admin path may correct it. */
	dateOfBirth: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
		.optional(),
	preferences: z
		.object({
			notifications: z
				.object({
					email: z.boolean().optional(),
					sms: z.boolean().optional(),
					whatsapp: z.boolean().optional(),
					push: z.boolean().optional(),
				})
				.optional(),
		})
		.optional(),
});

export const changePasswordSchema = z.object({
	currentPassword: z.string().min(1, "Current password is required"),
	newPassword: z.string().min(8, "Password must be at least 8 characters"),
});
