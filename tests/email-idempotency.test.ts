import type { Job } from "bullmq";
import { afterAll, describe, expect, it } from "vitest";
import { IdempotentWorkerService } from "@/bases";
import { CacheService } from "@/services/cache.service";

/* @info - The lock used to be deleted the moment a job ended, so the same key a few seconds
 * later ran again. With a done window, a repeat is skipped; a failure still frees the key. */
class Probe extends IdempotentWorkerService<{ idempotencyKey: string }> {
	runs = 0;
	fail = false;
	constructor(ttl: number) {
		super({
			queueName: `probe-${Math.random().toString(36).slice(2)}`,
			alias: "Probe",
		});
		this.doneTtlSeconds = ttl;
	}
	protected async idempotentProcess() {
		this.runs += 1;
		if (this.fail) throw new Error("boom");
	}
	go = (key: string) =>
		this.process({ data: { idempotencyKey: key } } as Job<{
			idempotencyKey: string;
		}>);
}

describe("idempotent worker", () => {
	const workers: Probe[] = [];
	const make = (ttl: number) => {
		const w = new Probe(ttl);
		workers.push(w);
		return w;
	};
	const key = () => `test-${Date.now()}-${Math.random()}`;

	afterAll(async () => {
		for (const w of workers) await w.stop();
	});

	it("skips a repeat of a finished job inside the done window", async () => {
		const w = make(60);
		const k = key();
		await w.go(k);
		await w.go(k);
		expect(w.runs).toBe(1);
		await CacheService.getInstance().redis.del(`job:lock:${k}`);
	});

	it("still allows a repeat when no done window is set", async () => {
		const w = make(0);
		const k = key();
		await w.go(k);
		await w.go(k);
		expect(w.runs).toBe(2);
	});

	it("frees the key when the job fails, so the retry runs", async () => {
		const w = make(60);
		const k = key();
		w.fail = true;
		await expect(w.go(k)).rejects.toThrow("boom");
		w.fail = false;
		await w.go(k);
		expect(w.runs).toBe(2);
		await CacheService.getInstance().redis.del(`job:lock:${k}`);
	});
});
