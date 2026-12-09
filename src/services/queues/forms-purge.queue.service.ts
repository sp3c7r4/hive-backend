import { BaseQueueService } from "@/bases/services/base.queue.service";
import { TTL } from "@/constants";
import { QueueNames } from "@/enums";
import { serviceLogger } from "@/utils";

export class FormsPurgeQueueService extends BaseQueueService<{
	idempotencyKey: string;
}> {
	private static instance: FormsPurgeQueueService;
	private readonly log = serviceLogger("FormsPurgeQueueService");

	private constructor() {
		super({ queueName: QueueNames.FORMS_PURGE, alias: "FormsPurgeQueue" });
	}

	static getInstance(): FormsPurgeQueueService {
		if (!this.instance) this.instance = new FormsPurgeQueueService();
		return this.instance;
	}

	/** @info - Fixed repeat key, so a worker restart never stacks a second schedule. */
	startRepeatingJob = async () => {
		await this.getQueue().add(
			"forms-purge",
			{ idempotencyKey: "cron:forms-purge" },
			{
				repeat: { every: TTL.IN_24_HOURS * 1000 },
				removeOnComplete: { age: TTL.IN_AN_HOUR, count: 10 },
				removeOnFail: { age: TTL.IN_24_HOURS },
			},
		);
		this.log.info("Forms purge registered (daily)");
	};
}
