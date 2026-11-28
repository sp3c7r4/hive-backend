import { and, eq } from "drizzle-orm";
import { config } from "@/config";
import { getDb } from "@/db/postgres.db";
import { JobNames } from "@/enums";
import {
	throwBadRequestError,
	throwNotFoundError,
} from "@/helpers/errors/throw-errors";
import type { IAuthData } from "@/interfaces/auth/auth.interface";
import {
	CourseMessages,
	LessonMessages,
} from "@/modules/courses/course.message";
import { courses, lessons, modules } from "@/modules/courses/course.model";
import { GoogleDriveService } from "@/modules/google-drive";
import { MediaQueueService } from "@/services/queues/media.queue.service";
import { MAX_MEDIA_BYTES, MediaJobMessages } from "./media-jobs.message";

export interface DriveFileInfo {
	id: string;
	name: string;
	mimeType: string;
	size: number;
}

/**
 * @info - The Drive read is a property, not a call, so the rules below (mime, size,
 * dedupe, ownership) are tested without Google. Production leaves it alone.
 */
export type DriveReader = (
	userId: number,
	fileId: string,
) => Promise<DriveFileInfo>;

export class MediaJobService {
	private static instance: MediaJobService;

	static getInstance(): MediaJobService {
		if (!this.instance) this.instance = new MediaJobService();
		return this.instance;
	}

	private readonly queue = MediaQueueService.getInstance();
	private readonly drive = GoogleDriveService.getInstance();

	driveReader: DriveReader = async (userId, fileId) => {
		const token = await this.drive.accessTokenFor(userId);
		const client = this.drive.driveFor(token);
		const file = await client.files.get({
			fileId,
			fields: "id,name,mimeType,size",
		});
		return {
			id: file.data.id ?? fileId,
			name: file.data.name ?? "drive-video",
			mimeType: file.data.mimeType ?? "",
			size: Number(file.data.size ?? 0),
		};
	};

	/** @info - Walk lesson → module → course, as the quiz service does, so an
	 *  instructor can only touch their own lesson. */
	ownedLesson = async (lessonId: number, authData: IAuthData) => {
		const lesson = await getDb()
			.select({
				id: lessons.id,
				moduleId: lessons.moduleId,
				pptxUrl: lessons.pptxUrl,
				videoUrl: lessons.videoUrl,
			})
			.from(lessons)
			.where(eq(lessons.id, Number(lessonId)))
			.limit(1);

		const row = lesson[0] ?? throwNotFoundError(LessonMessages.NOT_FOUND);

		const course = await getDb()
			.select({ id: courses.id, instructorId: courses.instructorId })
			.from(modules)
			.innerJoin(courses, eq(courses.id, modules.courseId))
			.where(eq(modules.id, Number(row.moduleId)))
			.limit(1);

		const owner = course[0] ?? throwNotFoundError(LessonMessages.NOT_FOUND);
		if (Number(owner.instructorId) !== Number(authData.id)) {
			/* @info - One message for "not yours" and "does not exist", so an id is
			 * never confirmed to a stranger. */
			throwNotFoundError(CourseMessages.NOT_FOUND);
		}

		return row;
	};

	startDriveIngest = async (
		lessonId: number,
		fileId: string,
		authData: IAuthData,
		reader: DriveReader = this.driveReader,
	) => {
		const lesson = await this.ownedLesson(lessonId, authData);

		let read: DriveFileInfo | null = null;
		try {
			read = await reader(Number(authData.id), fileId);
		} catch (error: any) {
			if (error?.statusCode || error?.status) throw error;
		}
		const info =
			read ?? throwBadRequestError(MediaJobMessages.DRIVE_UNAVAILABLE);

		if (!info.mimeType.startsWith("video/")) {
			throwBadRequestError(MediaJobMessages.DRIVE_NOT_VIDEO);
		}
		if (info.size > MAX_MEDIA_BYTES) {
			throwBadRequestError(MediaJobMessages.TOO_LARGE);
		}

		const { jobId } = await this.queue.enqueue(
			JobNames.DRIVE_INGEST,
			lesson.id,
			{
				lessonId: lesson.id,
				ownerId: Number(authData.id),
				fileId,
				fileName: info.name,
				mimeType: info.mimeType,
				size: info.size,
			},
		);

		await this.markJob(lesson.id, {
			mediaSource: "drive",
			driveFileId: fileId,
			mediaJobId: jobId,
		});

		return { jobId, state: "queued" as const };
	};

	startPptxConvert = async (lessonId: number, authData: IAuthData) => {
		const lesson = await this.ownedLesson(lessonId, authData);
		const sourceUrl =
			lesson.pptxUrl ?? throwBadRequestError(MediaJobMessages.NO_DECK);

		const { jobId } = await this.queue.enqueue(
			JobNames.PPTX_CONVERT,
			lesson.id,
			{
				lessonId: lesson.id,
				ownerId: Number(authData.id),
				sourceUrl,
			},
		);

		await this.markJob(lesson.id, { mediaSource: "pptx", mediaJobId: jobId });

		return { jobId, state: "queued" as const };
	};

	/** @info - Owner-only: another user's job answers exactly like a missing one. */
	status = async (jobId: string, authData: IAuthData) => {
		const job = await this.queue.findJob(jobId);
		if (!job || Number(job.data.ownerId) !== Number(authData.id)) {
			return throwNotFoundError(MediaJobMessages.JOB_NOT_FOUND);
		}

		const payload = await this.queue.read(job);
		if (payload.state !== "done") return payload;

		/* @info - A finished job answers with the URL it wrote, so the drawer can
		 * play the copy without a second round trip to the curriculum. */
		return { ...payload, url: await this.writtenUrl(job.name, job.data.lessonId) };
	};

	private writtenUrl = async (name: string, lessonId: number) => {
		const rows = await getDb()
			.select({ videoUrl: lessons.videoUrl, pdfUrl: lessons.pdfUrl })
			.from(lessons)
			.where(eq(lessons.id, Number(lessonId)))
			.limit(1);

		const row = rows[0];
		if (!row) return null;
		return name === "pptx_convert" ? row.pdfUrl : row.videoUrl;
	};

	private markJob = async (
		lessonId: number,
		values: Partial<{
			mediaSource: string | null;
			driveFileId: string | null;
			mediaJobId: string | null;
		}>,
	) => {
		await getDb().update(lessons).set(values).where(eq(lessons.id, lessonId));
	};

	/** Shared by the worker, so the outcome write lives in one place. */
	finishDrive = async (
		lessonId: number,
		mediaJobId: string,
		videoUrl: string,
	) => {
		const db = getDb();
		await db
			.update(lessons)
			.set({ videoUrl, mediaJobId: null, mediaSource: "drive" })
			.where(and(eq(lessons.id, lessonId), eq(lessons.mediaJobId, mediaJobId)));
	};

	finishConvert = async (
		lessonId: number,
		mediaJobId: string,
		pdfUrl: string,
	) => {
		await getDb()
			.update(lessons)
			.set({ pdfUrl, mediaJobId: null, mediaSource: "pptx" })
			.where(and(eq(lessons.id, lessonId), eq(lessons.mediaJobId, mediaJobId)));
	};

	/** @info - Failure keeps the previous media: only the job marker is cleared. */
	clearJob = async (lessonId: number, mediaJobId: string) => {
		await getDb()
			.update(lessons)
			.set({ mediaJobId: null })
			.where(and(eq(lessons.id, lessonId), eq(lessons.mediaJobId, mediaJobId)));
	};

	get deployEnv() {
		return config.deployEnv;
	}
}
