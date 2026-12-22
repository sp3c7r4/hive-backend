import type { Job } from "bullmq";
import { BaseWorkerService } from "@/bases";
import { QueueNames } from "@/enums";
import { purgeForms } from "@/modules/forms/forms.purge";
import { purgeMail } from "@/modules/mail/mail.purge";
import { serviceLogger } from "@/utils";

export class FormsPurgeWorkerService extends BaseWorkerService<
	Record<string, unknown>
> {
	private static instance: FormsPurgeWorkerService;
	private readonly _log = serviceLogger("Forms Purge Worker");

	static getInstance() {
		if (!this.instance) this.instance = new FormsPurgeWorkerService();
		return this.instance;
	}

	private constructor() {
		super({
			queueName: QueueNames.FORMS_PURGE,
			alias: "FormsPurgeWorker",
			concurrency: 1,
		});
	}

	protected async process(_job: Job) {
		const result = await purgeForms();
		this._log.info("Forms purge done", result);
		/* @info - Hive Mail bodies share the daily purge job (spec 2026-12-22, D11). */
		this._log.info("Mail purge done", await purgeMail());
	}
}
