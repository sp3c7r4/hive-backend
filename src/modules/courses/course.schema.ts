import { z } from "zod";
import {
	CourseDifficulty,
	CourseStatus,
	CourseVisibility,
	LessonMeetingType,
	LessonType,
} from "@/enums";

const coerceBool = (val: unknown) => {
	if (typeof val === "string") return val === "true" || val === "1";
	return val;
};

const coerceInt = (val: unknown) => {
	if (typeof val === "string") {
		const n = Number(val);
		return Number.isNaN(n) ? val : n;
	}
	return val;
};

export const createCourseSchema = z.object({
	communityId: z.number().int(),
	title: z.string().min(1).max(255),
	subtitle: z.string().max(500).optional(),
	description: z.string().optional(),
	category: z.string().max(255).optional(),
	difficulty: z.nativeEnum(CourseDifficulty).optional(),
	visibility: z.nativeEnum(CourseVisibility).optional(),
	price: z.number().int().default(0),
	isFree: z.boolean().optional(),
	sequentialAccess: z.boolean().optional(),
	dripContent: z.boolean().optional(),
	offerCertificate: z.boolean().optional(),
	minCompletionPercent: z.number().int().min(0).max(100).optional(),
	minQuizScorePercent: z.number().int().min(0).max(100).optional(),
	minAttendancePercent: z.number().int().min(0).max(100).optional(),
	coverImageUrl: z.string().max(500).optional(),
});

/** @info - Body of PATCH /courses/:id/community. Its own contract because the
 * general update allowlist deliberately strips communityId (mass-assignment), so
 * moving a course declares that one column explicitly here. */
export const moveCourseCommunitySchema = z.object({
	communityId: z.preprocess(coerceInt, z.number().int().positive()),
});

/** @info - FormData variant: all fields are strings, booleans/ints need coercion */
export const createCourseFormSchema = z.object({
	communityId: z.preprocess(coerceInt, z.number().int()),
	title: z.string().min(1).max(255),
	subtitle: z.string().max(500).optional(),
	description: z.string().optional(),
	category: z.string().max(255).optional(),
	difficulty: z.nativeEnum(CourseDifficulty).optional(),
	visibility: z.nativeEnum(CourseVisibility).optional(),
	price: z.preprocess(coerceInt, z.number().int().optional()),
	/* @info - Monthly subscription price, same kobo unit as `price`. The create
	 * page collects it, so the create contract must declare it (undeclared keys
	 * are dropped); nullable/optional mirrors updateCourseSchema. */
	monthlyPrice: z.preprocess(
		coerceInt,
		z.number().int().min(0).nullable().optional(),
	),
	isFree: z.preprocess(coerceBool, z.boolean().optional()),
	sequentialAccess: z.preprocess(coerceBool, z.boolean().optional()),
	dripContent: z.preprocess(coerceBool, z.boolean().optional()),
	/* @info - Declared so the create contract matches PATCH (updateCourseSchema)
	 * and the page's FormData; omitted stays undefined so the model defaults
	 * (both true) stay authoritative. */
	allowComments: z.preprocess(coerceBool, z.boolean().optional()),
	allowDownloads: z.preprocess(coerceBool, z.boolean().optional()),
	offerCertificate: z.preprocess(coerceBool, z.boolean().optional()),
	minCompletionPercent: z.preprocess(
		coerceInt,
		z.number().int().min(0).max(100).optional(),
	),
	minQuizScorePercent: z.preprocess(
		coerceInt,
		z.number().int().min(0).max(100).optional(),
	),
	minAttendancePercent: z.preprocess(
		coerceInt,
		z.number().int().min(0).max(100).optional(),
	),
	/* @info - Upload-path cover key (set by the upload middleware / the file
	 * field). Declared so the create allowlist keeps it, mirroring
	 * createCourseSchema and PATCH's updateCourseSchema. */
	coverImageUrl: z.string().max(500).optional(),
});

export const createModuleSchema = z.object({
	title: z.string().min(1).max(255),
	description: z.string().optional(),
	sortOrder: z.number().int().default(0),
	/* @info - Drip. A bare date is first thing that morning in Lagos; a full ISO instant is
	 *         taken as given; null clears the lock; absent leaves it alone. */
	unlockAt: z
		.string()
		.refine(
			(value) => !Number.isNaN(new Date(value).getTime()),
			"unlockAt must be a date",
		)
		.nullable()
		.optional(),
});

export const createLessonSchema = z.object({
	title: z.string().min(1).max(255),
	description: z.string().optional(),
	type: z.nativeEnum(LessonType).default(LessonType.VIDEO),
	duration: z.string().max(100).optional(),
	/* @info - Optional, not default 0: the service puts a lesson last when the caller
	 *         does not pin a position, and a default here made "not sent" look like
	 *         "first", which is what rendered every new lesson second. */
	sortOrder: z.number().int().optional(),
	freePreview: z.boolean().optional(),
	randomizeQuestions: z.boolean().optional(),
	videoUrl: z.string().max(1000).optional(),
	pdfUrl: z.string().max(1000).optional(),
	pptxUrl: z.string().max(1000).optional(),
	driveUrl: z.string().max(1000).optional(),
	/* @info - Live meeting input. These four are stored on the lesson's live
	 * session (migration 0028 dropped the matching lessons columns), so they are
	 * accepted here and split off before the lesson insert. The legacy
	 * liveMeetingLink/liveMeetingDate fields are gone from the API entirely. */
	meetingType: z.nativeEnum(LessonMeetingType).optional(),
	meetingUrl: z.string().max(1000).optional(),
	/* @info - Drizzle timestamp columns need Date objects; the client sends
	 * an ISO string. z.coerce.date() converts (and 400s on junk) - without
	 * it every schedule save died on value.toISOString(). */
	scheduledAt: z.coerce.date().optional(),
	durationMinutes: z.number().int().min(5).max(600).optional(),
	/** @info - Assessment only: minutes allowed; absent or null means untimed. */
	timeLimitMinutes: z.number().int().positive().nullable().optional(),
	attachmentUrl: z.string().max(1000).optional(),
	/** @info - Lesson-type-specific settings (e.g. assignment rubric/due date) */
	settings: z.record(z.string(), z.any()).optional(),
});

export const updateCourseSchema = z.object({
	title: z.string().min(1).max(255).optional(),
	subtitle: z.string().max(500).optional(),
	description: z.string().optional(),
	category: z.string().max(255).optional(),
	difficulty: z.nativeEnum(CourseDifficulty).optional(),
	visibility: z.nativeEnum(CourseVisibility).optional(),
	price: z.number().int().min(0).optional(),
	isFree: z.boolean().optional(),
	sequentialAccess: z.boolean().optional(),
	dripContent: z.boolean().optional(),
	allowComments: z.boolean().optional(),
	allowDownloads: z.boolean().optional(),
	offerCertificate: z.boolean().optional(),
	minCompletionPercent: z.number().int().min(0).max(100).optional(),
	minQuizScorePercent: z.number().int().min(0).max(100).optional(),
	minAttendancePercent: z.number().int().min(0).max(100).optional(),
	monthlyPrice: z.number().int().min(0).nullable().optional(),
	coverImageUrl: z.string().max(500).optional(),
	status: z.nativeEnum(CourseStatus).optional(),
});
export const updateModuleSchema = createModuleSchema.partial();
export const updateLessonSchema = createLessonSchema.partial();

/**
 * @info - A bulk reorder carries the parent's full child list in the wanted order.
 *
 * Strict, because the controller hands the service `validated("json")` and an
 * unknown key would otherwise be dropped silently; `.max(500)` bounds both the
 * transaction's lock set and the response. The service compares the list against
 * the parent's rows and refuses anything that is not exactly that set, so a stale
 * client cannot reorder a subset.
 */
export const reorderSchema = z
	.object({
		ids: z.array(z.number().int().positive()).min(1).max(500),
	})
	.strict();

export const generateMeetingSchema = z.object({
	provider: z.enum(["google", "zoom"]),
	summary: z.string().min(1),
	description: z.string().optional(),
	startTime: z.string().min(1),
	endTime: z.string().min(1),
	attendees: z
		.array(
			z.object({
				entityId: z.number().int(),
				entityType: z.string(),
			}),
		)
		.optional(),
	duration: z.number().int().optional(),
	autoRecord: z.boolean().optional(),
});
