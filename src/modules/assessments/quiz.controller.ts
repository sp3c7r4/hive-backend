import type { Context } from "hono";
import { StatusCodes } from "http-status-codes";
import { sendSuccessResponse } from "@/helpers";
import { sendErrorResponse } from "@/helpers/response/send-response";
import { QuizImportMessages, QuizMessages } from "./quiz.message";
import { QuizService } from "./quiz.service";
import { buildImportTemplate } from "./quiz-import.template";

export class QuizController {
	private static instance: QuizController;
	private service: QuizService;

	static getInstance(): QuizController {
		if (!this.instance) this.instance = new QuizController();
		return this.instance;
	}

	private constructor() {
		this.service = QuizService.getInstance();
	}

	/* Student */

	submit = async (c: Context) => {
		const authData = c.get("authData");
		const { lessonId, answers } = await c.req.json();
		const data = await this.service.submit(authData, lessonId, answers);
		return sendSuccessResponse(c, {
			message: "Quiz submitted successfully",
			data,
		});
	};

	getAttempts = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.getAttempts(authData, lessonId);
		return sendSuccessResponse(c, {
			message: "Quiz attempts fetched successfully",
			data,
		});
	};

	/* Student: assessment attempt */

	startAssessment = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.startAssessment(authData, lessonId);
		return sendSuccessResponse(c, {
			message: QuizMessages.ASSESSMENT_STARTED,
			data,
		});
	};

	getAssessmentSession = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.getAssessmentSession(authData, lessonId);
		return sendSuccessResponse(c, {
			message: QuizMessages.ASSESSMENT_FETCHED,
			data,
		});
	};

	resetAssessmentAttempt = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const { userId } = await c.req.json();
		const data = await this.service.resetAssessmentAttempt(
			authData,
			lessonId,
			Number(userId),
		);
		return sendSuccessResponse(c, {
			message: QuizMessages.ATTEMPT_RESET,
			data,
		});
	};

	autosaveAttempt = async (c: Context) => {
		const authData = c.get("authData");
		const body = await c.req.json();
		const data = await this.service.autosaveAttempt(authData, body);
		return sendSuccessResponse(c, {
			message: QuizMessages.ATTEMPT_SAVED,
			data,
		});
	};

	/* Student: fetch quiz questions (answers stripped) */

	getLessonQuestions = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const data = await this.service.getLessonQuestions(authData, lessonId);
		return sendSuccessResponse(c, {
			message: "Quiz questions fetched successfully",
			data,
		});
	};

	/* Instructor: quiz results per course */

	listByCourse = async (c: Context) => {
		const authData = c.get("authData");
		const courseId = c.req.param("courseId");
		const data = await this.service.listByCourse(
			authData,
			courseId as unknown as number,
		);
		return sendSuccessResponse(c, {
			message: "Quiz results fetched successfully",
			data,
		});
	};

	/* Instructor: Quiz Builder */

	listQuestions = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = c.req.param("lessonId");
		const data = await this.service.listQuestions(
			authData,
			lessonId as unknown as number,
		);
		return sendSuccessResponse(c, {
			message: "Quiz questions fetched successfully",
			data,
		});
	};

	createQuestion = async (c: Context) => {
		const authData = c.get("authData");
		const lessonId = c.req.param("lessonId");
		const data = await this.service.createQuestion(authData, {
			...((await c.req.json()) as any),
			lessonId: lessonId as unknown as number,
		});
		return sendSuccessResponse(
			c,
			{
				message: "Quiz question created successfully",
				data,
			},
			StatusCodes.CREATED,
		);
	};

	/**
	 * @info - The template is served as a download rather than JSON, and generated from
	 * the same column list the import enforces.
	 */
	importTemplate = async (c: Context) => {
		const format = c.req.query("format") ?? "csv";
		if (format !== "csv" && format !== "xlsx") {
			return sendErrorResponse(
				c,
				{ message: QuizImportMessages.BAD_FORMAT },
				StatusCodes.BAD_REQUEST,
			);
		}

		const { buffer, contentType, filename } = buildImportTemplate(format);
		/* @info - Copied into a plain Uint8Array: Hono's body accepts that and refuses a
		 * Node Buffer, whose backing store may be shared. */
		const bytes = new Uint8Array(buffer.byteLength);
		bytes.set(buffer);
		return c.body(bytes, StatusCodes.OK, {
			"Content-Type": contentType,
			"Content-Disposition": `attachment; filename="${filename}"`,
		});
	};

	/**
	 * @info - Preview and import answer the same shape, so the dialog can render the
	 * preview it just received and swap one call for the other.
	 */
	private importFile = async (c: Context, mode: "preview" | "import") => {
		const authData = c.get("authData");
		const lessonId = Number(c.req.param("lessonId"));
		const body = await c.req.parseBody();
		const file = body.file;

		if (!(file instanceof File)) {
			return sendErrorResponse(
				c,
				{ message: QuizImportMessages.NO_FILE },
				StatusCodes.BAD_REQUEST,
			);
		}

		const result =
			mode === "preview"
				? await this.service.previewQuestionImport(authData, lessonId, file)
				: await this.service.importQuestions(authData, lessonId, file);

		if (!result.ok) {
			/* @info - The count is rows, not problems: one row with four bad cells is one
			 * row the instructor has to fix, and saying "4 rows" overstates the file. The
			 * service counts them before the 50-error cut. */
			return sendErrorResponse(
				c,
				{
					message: QuizImportMessages.ROWS_FAILED(result.failedRows),
					errors: result.errors,
					errorsTruncated: result.errorsTruncated,
				} as never,
				StatusCodes.BAD_REQUEST,
			);
		}

		const count = result.rows.length;
		return sendSuccessResponse(c, {
			/* @info - A one-row file should not read "1 questions". */
			message: `${count} question${count === 1 ? "" : "s"} ${
				mode === "preview"
					? QuizImportMessages.PREVIEWED
					: QuizImportMessages.IMPORTED
			}`,
			data: { total: count, rows: result.rows },
		});
	};

	previewQuestionImport = async (c: Context) => this.importFile(c, "preview");

	importQuestions = async (c: Context) => this.importFile(c, "import");

	getQuestion = async (c: Context) => {
		const authData = c.get("authData");
		const questionId = c.req.param("questionId");
		const data = await this.service.getQuestion(
			authData,
			questionId as unknown as number,
		);
		return sendSuccessResponse(c, {
			message: "Quiz question fetched successfully",
			data,
		});
	};

	updateQuestion = async (c: Context) => {
		const authData = c.get("authData");
		const questionId = c.req.param("questionId");
		const data = await this.service.updateQuestion(
			authData,
			questionId as unknown as number,
			await c.req.json(),
		);
		return sendSuccessResponse(c, {
			message: "Quiz question updated successfully",
			data,
		});
	};

	deleteQuestion = async (c: Context) => {
		const authData = c.get("authData");
		const questionId = c.req.param("questionId");
		await this.service.deleteQuestion(
			authData,
			questionId as unknown as number,
		);
		return sendSuccessResponse(c, {
			message: "Quiz question deleted successfully",
		});
	};
}
