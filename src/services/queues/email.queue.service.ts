import { BaseQueueService } from "@/bases/services/base.queue.service";
import { type EmailTemplates, QueueNames } from "@/enums";

export interface EmailJobData<L> {
	message: {
		to: string;
		subject: string;
		text?: string;
		cc?: string[];
		bcc?: string[];
		replyTo?: string;
		headers?: Record<string, string>;
		/* @info - A calendar invite is the first real attachment; nodemailer takes the
		 * shape below, so the job type carries it rather than the worker growing a
		 * per-template special case. */
		attachments?: {
			filename?: string;
			content?: string;
			contentType?: string;
		}[];
	};
	template: EmailTemplates;
	locals: L;
	identifier?: string;
	/** @info - Hive Mail: the From display name and the recipient row to mark when the job ends. */
	fromName?: string;
	track?: { recipientId: number };
	idempotencyKey?: string;
}

export class EmailQueueService extends BaseQueueService<EmailJobData<any>> {
	private static instance: EmailQueueService;

	private constructor() {
		super({
			queueName: QueueNames.EMAIL,
			alias: "EmailQueue",
			// no priority - prioritized jobs were never drained to wait in prod
			args: {},
		});
	}

	static getInstance(): EmailQueueService {
		if (!this.instance) {
			this.instance = new EmailQueueService();
		}
		return this.instance;
	}
}
