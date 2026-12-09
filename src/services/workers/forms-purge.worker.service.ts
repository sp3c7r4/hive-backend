import type { Job } from "bullmq";
import { BaseWorkerService } from "@/bases";
import { QueueNames } from "@/enums";
import { purgeForms } from "@/modules/forms/forms.purge";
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
	}
}
