export const MediaJobMessages = {
	STARTED: "Copying the file into Hive storage",
	STATUS: "Media job status",
	JOB_NOT_FOUND: "That job is no longer running.",
	LESSON_NOT_FOUND: "Lesson not found",
	DRIVE_NOT_VIDEO:
		"That file is not a video. Pick an MP4, MOV, WebM or MPEG file.",
	TOO_LARGE:
		"That file is over 5 GB, which is the most a Hive lesson can hold.",
	DRIVE_UNAVAILABLE: "Hive could not read that file from Google Drive.",
};

/** @info - 5 GB is single-part PutObject's ceiling, and the spec refuses earlier
 *  with a message that names the limit. */
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024 * 1024;
