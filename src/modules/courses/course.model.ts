import { relations, sql } from "drizzle-orm";
import {
	boolean,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import {
	CourseDifficulty,
	CourseStatus,
	CourseVisibility,
	LessonStatus,
	LessonType,
	TableNames,
} from "@/enums";
import { softDelete } from "@/models/soft-delete.model";
import { timestamps } from "@/models/timestamps.b.model";
import {
	assignmentSubmissions,
	quizAttempts,
	quizQuestions,
} from "@/modules/assessments/assessment.model";
import { certificates } from "@/modules/certificates/certificate.model";
import { communities } from "@/modules/communities/community.model";
import {
	enrollments,
	lessonProgress,
} from "@/modules/enrollments/enrollment.model";
import { liveSessions } from "@/modules/live/live-session.model";
import { reviews } from "@/modules/reviews/review.model";
import { users } from "@/modules/user/user.model";

export const courseDifficultyEnum = pgEnum(
	"course_difficulty",
	Object.values(CourseDifficulty) as [string, ...string[]],
);
export const courseVisibilityEnum = pgEnum(
	"course_visibility",
	Object.values(CourseVisibility) as [string, ...string[]],
);
export const courseStatusEnum = pgEnum(
	"course_status",
	Object.values(CourseStatus) as [string, ...string[]],
);
export const lessonTypeEnum = pgEnum(
	"lesson_type",
	Object.values(LessonType) as [string, ...string[]],
);
export const lessonStatusEnum = pgEnum(
	"lesson_status",
	Object.values(LessonStatus) as [string, ...string[]],
);

/** @info - A course belongs to one community and is owned by one user (instructor) */
export const courses = pgTable(
	TableNames.COURSES,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		instructorId: integer("instructor_id")
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		communityId: integer("community_id")
			.notNull()
			.references(() => communities.id, { onDelete: "restrict" }),
		title: varchar("title", { length: 255 }).notNull(),
		slug: varchar("slug", { length: 255 }).notNull(),
		subtitle: varchar("subtitle", { length: 500 }),
		description: text("description"),
		category: varchar("category", { length: 255 }),
		difficulty: courseDifficultyEnum("difficulty")
			.default("beginner")
			.notNull(),
		visibility: courseVisibilityEnum("visibility").default("public").notNull(),
		price: integer("price").default(0).notNull(),
		isFree: boolean("is_free").default(true),
		monthlyPrice: integer("monthly_price"),
		coverImageUrl: varchar("cover_image_url", { length: 500 }),
		sequentialAccess: boolean("sequential_access").default(false),
		dripContent: boolean("drip_content").default(false),
		allowComments: boolean("allow_comments").default(true),
		allowDownloads: boolean("allow_downloads").default(true),
		offerCertificate: boolean("offer_certificate").default(false),
		minCompletionPercent: integer("min_completion_percent").default(80),
		minQuizScorePercent: integer("min_quiz_score_percent").default(70),
		minAttendancePercent: integer("min_attendance_percent").default(60),
		status: courseStatusEnum("status").default("draft").notNull(),
		/* @info - Not maintained. This column is created at 0 and nothing has ever
		 * written to it, so reading it reports zero students on a course full of them.
		 * Do not read it for a count, a sort or a revenue sum: derive from enrollments
		 * (2026-10-08-counts-locked-curriculum-bulk-invite-design.md, D1 and D2). */
		enrollmentCount: integer("enrollment_count").default(0),
		averageRating: integer("average_rating").default(0),
		reviewCount: integer("review_count").default(0),
		...timestamps,
		...softDelete,
	},
	(table) => [
		uniqueIndex("uq_courses_slug").on(table.slug),
		index("idx_courses_instructor").on(table.instructorId),
		index("idx_courses_community").on(table.communityId),
		index("idx_courses_status").on(table.status),
		index("idx_courses_category").on(table.category),
	],
);

/** @info - Ordered container for lessons within a course */
export const modules = pgTable(
	TableNames.MODULES,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		courseId: integer("course_id")
			.notNull()
			.references(() => courses.id, { onDelete: "cascade" }),
		title: varchar("title", { length: 255 }).notNull(),
		description: text("description"),
		sortOrder: integer("sort_order").default(0).notNull(),
		/* @info - Drip: the instant this module opens for students. NULL means open, which is
		 *         what every module was before this column existed. */
		unlockAt: timestamp("unlock_at", { withTimezone: true }),
		...timestamps,
	},
	(table) => [index("idx_modules_course").on(table.courseId)],
);

/** @info - Individual lesson within a module — video, PDF, live, quiz, or assignment */
export const lessons = pgTable(
	TableNames.LESSONS,
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		moduleId: integer("module_id")
			.notNull()
			.references(() => modules.id, { onDelete: "cascade" }),
		title: varchar("title", { length: 255 }).notNull(),
		description: text("description"),
		type: lessonTypeEnum("type").default("video").notNull(),
		duration: varchar("duration", { length: 100 }),
		sortOrder: integer("sort_order").default(0).notNull(),
		freePreview: boolean("free_preview").default(false),
		randomizeQuestions: boolean("randomize_questions").default(false).notNull(),
		status: lessonStatusEnum("status").default("draft").notNull(),
		/* @info - A lesson that IS a live thing points at its session. The old
		 * live columns (meeting_type/meeting_url/scheduled_at/live_status/
		 * duration_minutes and the dead live_meeting_* pair) were dropped in
		 * migration 0028: schedule, url and status live on the session now, and the
		 * API still exposes them under their old names sourced from the join
		 * (see live-session.mapper). */
		liveSessionId: integer("live_session_id").references(
			() => liveSessions.id,
			{ onDelete: "set null" },
		),
		videoUrl: varchar("video_url", { length: 1000 }),
		pdfUrl: varchar("pdf_url", { length: 1000 }),
		/* @info - The uploaded .pptx itself. There is no derived artifact: the
		 * student's browser parses this file, and the AI tutor reads its slide
		 * XML directly (see extractPptxText). */
		pptxUrl: varchar("pptx_url", { length: 1000 }),
		attachmentUrl: varchar("attachment_url", { length: 1000 }),
		driveUrl: varchar("drive_url", { length: 1000 }),
		/* @info - Ingest: where the media comes from (`drive` when we copied a file
		 * in), which Drive file it was, and the BullMQ job currently working on it.
		 * The job itself lives in Redis; these three are what survives a reload. */
		mediaSource: varchar("media_source", { length: 20 }),
		driveFileId: varchar("drive_file_id", { length: 255 }),
		mediaJobId: varchar("media_job_id", { length: 120 }),
		/* @info - Assessment attempt window. Nullable on every lesson type and read
		 * only for assessments, where an absent value means untimed, so no existing
		 * lesson changes behaviour. The CHECK that keeps it positive lives in
		 * migration 0032, next to the copy of this shape. */
		timeLimitMinutes: integer("time_limit_minutes"),
		settings: jsonb("settings"),
		...timestamps,
	},
	(table) => [
		index("idx_lessons_module").on(table.moduleId),
		index("idx_lessons_type").on(table.type),
		index("idx_lessons_status").on(table.status),
		/* @info - One session per lesson; partial so the column stays free for the
		 * many lessons that are not meetings. */
		uniqueIndex("uq_lessons_live_session")
			.on(table.liveSessionId)
			.where(sql`live_session_id IS NOT NULL`),
	],
);

export type Course = typeof courses.$inferSelect;
export type NewCourse = typeof courses.$inferInsert;
export type Module = typeof modules.$inferSelect;
export type NewModule = typeof modules.$inferInsert;
export type Lesson = typeof lessons.$inferSelect;
export type NewLesson = typeof lessons.$inferInsert;

/** @info - Relations */
export const coursesRelations = relations(courses, ({ one, many }) => ({
	instructor: one(users, {
		fields: [courses.instructorId],
		references: [users.id],
	}),
	community: one(communities, {
		fields: [courses.communityId],
		references: [communities.id],
	}),
	modules: many(modules),
	enrollments: many(enrollments),
	certificates: many(certificates),
	reviews: many(reviews),
}));

export const modulesRelations = relations(modules, ({ one, many }) => ({
	course: one(courses, {
		fields: [modules.courseId],
		references: [courses.id],
	}),
	lessons: many(lessons),
}));

export const lessonsRelations = relations(lessons, ({ one, many }) => ({
	module: one(modules, {
		fields: [lessons.moduleId],
		references: [modules.id],
	}),
	quizQuestions: many(quizQuestions),
	quizAttempts: many(quizAttempts),
	assignmentSubmissions: many(assignmentSubmissions),
	lessonProgress: many(lessonProgress),
}));
