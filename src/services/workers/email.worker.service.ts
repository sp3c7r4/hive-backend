import type { Job } from "bullmq";
import { IdempotentWorkerService } from "@/bases";
import { QueueNames } from "@/enums";
import { maskEmail } from "@/helpers/log-redact.helper";
import { markMailRecipient } from "@/modules/mail/mail.tracking";
import { EmailService } from "@/services/mail.service";
import { logger } from "@/utils";

interface EmailJobData {
	message: {
		to: string;
		subject: string;
		text?: string;
		cc?: string[];
		bcc?: string[];
		replyTo?: string;
		headers?: Record<string, string>;
		attachments?: {
			filename?: string;
			content?: string;
			contentType?: string;
		}[];
	};
	template: string;
	locals: Record<string, any>;
	identifier?: string;
	fromName?: string;
	track?: { recipientId: number };
	idempotencyKey?: string;
}

export class EmailWorkerService extends IdempotentWorkerService<EmailJobData> {
	private static instance: EmailWorkerService;

	private readonly emailService: EmailService;

	/* @info - A week: long enough to absorb a double-clicked publish or a retried request,
	 * short enough that a legitimate resend with the same key works the next week. */
	protected override doneTtlSeconds = 7 * 24 * 60 * 60;

	static getInstance() {
		if (!this.instance) {
			this.instance = new EmailWorkerService();
		}
		return this.instance;
	}

	private constructor(concurrency = 10) {
		super({
			queueName: QueueNames.EMAIL,
			alias: "EmailWorker",
			concurrency,
		});
		this.emailService = EmailService.getInstance();
	}

	protected async idempotentProcess(job: Job<EmailJobData>) {
		try {
			logger.info(`Processing email job ${job.id}`, {
				jobName: job.name,
				recipient: maskEmail(job.data?.message?.to),
			});
			const { message, template, locals } = job.data;

			await this.emailService.send({
				message: message as never,
				template,
				locals,
				fromName: job.data.fromName,
			});
			if (job.data.track)
				await markMailRecipient(job.data.track.recipientId, "sent");

			logger.info(`Email job ${job.id} processed successfully`);
		} catch (error: any) {
			logger.error(`Error processing email job ${job.id}`, {
				error: error.message,
				stack: error.stack,
				recipient: maskEmail(job.data?.message?.to),
			});
			/* @info - Hive Mail: only the last attempt marks the row failed, with a fixed phrase. */
			if (job.data?.track && job.attemptsMade + 1 >= (job.opts?.attempts ?? 1))
				await markMailRecipient(
					job.data.track.recipientId,
					"failed",
					"Could not be sent",
				);
			throw error;
		}
	}
}
