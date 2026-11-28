import { beforeEach, describe, expect, it, vi } from "vitest";
import { LessonType } from "@/enums";

/* @info - The tutor's behaviour, not its prose. These legs pin the change from
 * "answer anything from general knowledge" to "answer about this course only",
 * and the context that makes that possible: the course, its outline and the open
 * lesson now travel with every question. */

const mocks = vi.hoisted(() => {
	const results: any[] = [];
	const chain: any = {
		select: () => chain,
		from: () => chain,
		innerJoin: () => chain,
		where: () => chain,
		groupBy: () => chain,
		orderBy: () => chain,
		limit: () => chain,
		then: async (resolve: any) => resolve(results.shift() ?? []),
	};
	return {
		db: {
			...chain,
			/* Lesson chunks: empty, so the description fallback is exercised. */
			execute: async () => ({ rows: [] }),
		},
		results,
		streamTextCalls: [] as any[],
		logs: [] as any[],
		hits: [] as any[],
		searchArgs: [] as any[][],
		embedCalls: 0,
		rate: 1,
	};
});

vi.mock("@/db/postgres.db", () => ({ getDb: () => mocks.db }));

vi.mock("@/services/cache.service", () => ({
	CacheService: {
		getInstance: () => ({
			incrBy: async () => mocks.rate,
		}),
	},
}));

vi.mock("ai", () => ({
	streamText: (args: any) => {
		mocks.streamTextCalls.push(args);
		void Promise.resolve(args.onFinish?.({ text: "a streamed answer" }));
		return { toTextStreamResponse: () => new Response("a streamed answer") };
	},
}));

vi.mock("@ai-sdk/deepseek", () => ({
	createDeepSeek: () => () => ({ modelId: "fake-deepseek" }),
}));

vi.mock("@/services/ai/embedding.service", () => ({
	EmbeddingService: {
		getInstance: () => ({
			embedQuery: async () => {
				mocks.embedCalls++;
				return [0.1, 0.2, 0.3];
			},
		}),
		toVectorLiteral: () => "[0.1,0.2,0.3]",
	},
}));

vi.mock("@/modules/ai-tutor/ai-tutor.repository", () => ({
	AiTutorRepository: class {
		searchChunks = async (...args: any[]) => {
			mocks.searchArgs.push(args);
			return mocks.hits;
		};
		createLog = async (input: any) => {
			mocks.logs.push(input);
		};
	},
}));

async function loadService() {
	vi.resetModules();
	const { AiTutorService } = await import(
		"@/modules/ai-tutor/ai-tutor.service"
	);
	return AiTutorService.getInstance();
}

/* @info - The service reads in a fixed order: enrollment, course, the course's
 * open lessons, the student's completed lessons, then (only when the course has
 * quizzes) the scores. Queue them in that order. */
const queueReads = ({
	enrolled = true,
	course = [
		{
			title: "Web Foundations",
			subtitle: "Build your first page",
			description: "HTML and CSS.",
			minQuizScorePercent: 70,
		},
	],
	lessons = [
		{
			lessonId: 11,
			title: "Welcome",
			type: LessonType.TEXT,
			moduleId: 1,
			moduleTitle: "Foundations",
			sortOrder: 0,
		},
	] as unknown[],
	completed = [] as unknown[],
	quizScores = [] as unknown[],
} = {}) => {
	mocks.results.push(enrolled ? [{ id: 903 }] : [], course, lessons, completed);
	if ((lessons as any[]).some((l) => l.type === LessonType.QUIZ)) {
		mocks.results.push(quizScores);
	}
};

const flush = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

const USER = 901;
const COURSE = 902;

const lastCall = () => mocks.streamTextCalls.at(-1);
const lastPrompt: () => string = () =>
	String(lastCall()?.messages?.at(-1)?.content);

describe("AiTutorService.chat", () => {
	beforeEach(() => {
		mocks.results.length = 0;
		mocks.streamTextCalls.length = 0;
		mocks.logs.length = 0;
		mocks.hits = [];
		mocks.searchArgs.length = 0;
		mocks.embedCalls = 0;
		mocks.rate = 1;
	});

	it("tells the model it may only help with this course", async () => {
		queueReads();

		const service = await loadService();
		await service.chat(USER, COURSE, "who won the world cup?");
		await flush();

		const system = String(lastCall()?.system);
		expect(system).toContain("only help with this course");
		expect(system).toContain(
			"I can only help with this course. Try asking me about the lesson you are on.",
		);
		/* The refusal that used to fire before the model saw anything is gone. */
		expect(lastPrompt()).not.toContain(
			"No course materials match this question",
		);
	});

	it("sends the current lesson's title and content with the question", async () => {
		queueReads({
			lessons: [
				{
					lessonId: 11,
					title: "Welcome",
					type: LessonType.TEXT,
					moduleId: 1,
					moduleTitle: "Foundations",
					sortOrder: 0,
				},
			],
		});
		/* The description fallback, since lesson_chunks answers empty. */
		mocks.results.push([{ description: "<p>Pages are built from boxes.</p>" }]);

		const service = await loadService();
		await service.chat(USER, COURSE, "summarise this lesson", 11);
		await flush();

		const prompt = lastPrompt();
		expect(prompt).toContain("Current lesson");
		expect(prompt).toContain("Welcome");
		expect(prompt).toContain("Pages are built from boxes.");
		/* The outline is part of the context too. */
		expect(prompt).toContain("Foundations");
		expect(prompt).toContain("Web Foundations");
	});

	it("ignores a lesson id that is not in this course's readable set", async () => {
		queueReads();

		const service = await loadService();
		await service.chat(USER, COURSE, "summarise this lesson", 999);
		await flush();

		const prompt = lastPrompt();
		expect(prompt).not.toContain("Current lesson");
		expect(prompt).not.toContain("Pages are built from boxes.");
	});

	it("sends no questions when the open lesson is an unfinished quiz", async () => {
		queueReads({
			lessons: [
				{
					lessonId: 12,
					title: "Module quiz",
					type: LessonType.QUIZ,
					moduleId: 1,
					moduleTitle: "Foundations",
					sortOrder: 1,
				},
			],
		});

		const service = await loadService();
		await service.chat(USER, COURSE, "what is the answer to question 1?", 12);
		await flush();

		const prompt = lastPrompt();
		expect(prompt).toContain("Current lesson");
		expect(prompt).toContain("Module quiz");
		expect(prompt).toContain("Do not reveal its questions or answers");
		expect(prompt).not.toContain("Correct answer");
		/* And its chunks are still not searchable: with the quiz the only lesson,
		 * there is nothing left to retrieve from, so no search is made at all. */
		expect(mocks.searchArgs).toHaveLength(0);
	});

	it("carries the earlier turns to the model", async () => {
		queueReads();

		const service = await loadService();
		await service.chat(USER, COURSE, "and the second one?", 11, [
			{ role: "user", content: "what is a box model?" },
			{ role: "assistant", content: "It is how margins and padding stack." },
		]);
		await flush();

		const messages = lastCall()?.messages ?? [];
		expect(messages).toHaveLength(3);
		expect(messages[0]).toEqual({
			role: "user",
			content: "what is a box model?",
		});
		expect(messages[1]).toEqual({
			role: "assistant",
			content: "It is how margins and padding stack.",
		});
		expect(String(messages[2].content)).toContain("and the second one?");
	});

	it("hands the model only chunks that clear the threshold, naming their lesson", async () => {
		queueReads();
		mocks.hits = [
			{
				id: 5,
				content: "An agent runs a Sense, Think, Act, Review loop.",
				lessonTitle: "How the course works",
				similarity: 0.81,
			},
			{ id: 6, content: "barely related", similarity: 0.2 },
		];

		const service = await loadService();
		const result = await service.chat(USER, COURSE, "what is an agent?");
		await flush();

		expect(lastPrompt()).toContain(
			"[1] (How the course works) An agent runs a Sense, Think, Act, Review loop.",
		);
		expect(lastPrompt()).not.toContain("barely related");
		expect(result.chunkIds).toEqual([5]);
		expect(mocks.logs[0]).toMatchObject({ chunkIds: [5], usedFallback: false });
	});

	it("refuses a question that trips the input guardrails, before any model call", async () => {
		queueReads();

		const service = await loadService();
		await expect(
			service.chat(USER, COURSE, "call me on 08031234567 instead"),
		).rejects.toThrow(/personal contact details/);

		expect(mocks.streamTextCalls).toHaveLength(0);
		expect(mocks.logs[0]).toMatchObject({ guardrail: "pii", chunkIds: [] });
	});

	it("refuses a student who is not enrolled in the course", async () => {
		queueReads({ enrolled: false });

		const service = await loadService();
		await expect(service.chat(USER, COURSE, "anything at all")).rejects.toThrow(
			/not enrolled/,
		);

		expect(mocks.streamTextCalls).toHaveLength(0);
	});

	it("stops a student who has spent the question budget", async () => {
		queueReads();
		mocks.rate = 21;

		const service = await loadService();
		await expect(service.chat(USER, COURSE, "again?")).rejects.toThrow(
			/asked a lot of questions/,
		);
		expect(mocks.streamTextCalls).toHaveLength(0);
	});
});
