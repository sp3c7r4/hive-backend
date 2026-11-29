import { config } from "@dotenvx/dotenvx";
import { ZodError, z } from "zod";

const getEnvFile = () => `.env.${process.env.NODE_ENV || "development"}`;
const envFile = getEnvFile();

config({ path: envFile, override: true });

const EnvSchema = z.object({
	PORT: z.coerce.number(),
	FRONTEND_URL: z.string().default("http://localhost:3000"),
	/* @info - Which storage root new objects land under (dev/, staging/, prod/), so a
	 * bucket shared by three environments stays readable. Never from a request. */
	DEPLOY_ENV: z.enum(["dev", "staging", "prod"]).default("dev"),
	/* @info - Where the media queue is consumed. "inline" is the single worker
	 * process as before; "container" means the converter image owns media jobs, so
	 * init.workers.ts must not register them. Two consumers would split the queue
	 * and let the host pick pptx jobs it cannot convert. */
	MEDIA_WORKER: z.enum(["inline", "container"]).default("inline"),
	/* @info - Defaulted from FRONTEND_URL's sibling PORT so an environment written
	 * before Drive existed still boots; only the Drive consent needs it. */
	GOOGLE_DRIVE_REDIRECT_URI: z.string().optional(),
	POSTGRES_DB_NAME: z.string(),
	POSTGRES_USER: z.string(),
	POSTGRES_PASSWORD: z.string(),
	POSTGRES_HOST: z.string(),
	POSTGRES_PORT: z.coerce.number(),
	POSTGRES_URI: z.string(),
	REDIS_URI: z.string(),
	/* @info - Prefixes Redis pub/sub channels (chat:user:*, grading-batch:*).
	 * Pub/sub is NOT scoped by Redis db index, so staging and prod sharing
	 * one Redis server would cross-talk on identical channel names. Prod
	 * leaves this empty; staging sets REDIS_CHANNEL_PREFIX=staging:. */
	REDIS_CHANNEL_PREFIX: z.string().default(""),
	HOSTNAME: z.string(),
	JWT_PRIVATE_KEY: z.string(),
	JWT_PUBLIC_KEY: z.string(),
	JWT_EXPIRES_IN: z.string(),
	JWT_ISSUER: z.string(),
	NODE_ENV: z.enum(["development", "production", "staging"]),
	SERVER_DOMAIN: z.string(),
	MAIL_DOMAIN: z.string(),
	/* @info - Which provider sends the mail. Optional so an environment written before this
	 *         existed still boots; absent means resend, what production uses today. */
	MAIL_PROVIDER: z.enum(["ses", "resend"]).optional(),
	ROOT_DOMAIN: z.string(),
	ORIGINS: z.string().transform((d) => {
		const parsed = JSON.parse(d);
		if (!Array.isArray(parsed)) throw new Error("ORIGINS must be an array");
		return parsed as string[];
	}),
	DARK_LOGO: z.url(),
	LIGHT_LOGO: z.url(),

	ENCRYPTION_KEY: z.string(),

	GOOGLE_CLIENT_ID: z.string(),
	GOOGLE_CLIENT_SECRET: z.string(),
	GOOGLE_REDIRECT_URI: z.string(),

	AWS_REGION: z.string(),
	AWS_ACCESS_KEY_ID: z.string(),
	AWS_SECRET_ACCESS_KEY: z.string(),
	AWS_BEDROCK_API_KEY: z.string(),
	AWS_S3_BUCKET: z.string(),
	/* @info - Live recording (phase 5). A separate, hand-managed bucket from the media
	 * one, with its own 90-day lifecycle: the default is the real bucket so a deploy that
	 * has not learned the variable yet still records. */
	RECORDINGS_BUCKET: z.string().default("hive-recordings-prod"),
	/* @info - Names the environment inside that one bucket (`prod` / `staging` /
	 * `dev`), so no dev run can write a prod key (D-P5-7). Defaulted per environment
	 * in config rather than required, so a missing variable can never produce an
	 * unprefixed key. */
	RECORDING_KEY_PREFIX: z.string().optional(),

	/* @info - Public media base (CloudFront in prod, public S3 in dev) */
	CDN_URL: z.string(),
	AWS_S3_ENDPOINT: z.string().optional(),
	/* @info - Email via Resend (SMTP). No SES policy needed. */
	RESEND_API_KEY: z.string(),
	RESEND_DOMAIN: z.string(),

	FACEBOOK_CLIENT_ID: z.string(),
	FACEBOOK_CLIENT_SECRET: z.string(),
	FACEBOOK_CONFIG_ID: z.string().optional(),

	GITHUB_CLIENT_ID: z.string(),
	GITHUB_CLIENT_SECRET: z.string(),

	TELEGRAM_API_ID: z.coerce.number(),
	TELEGRAM_API_HASH: z.string(),

	PAYSTACK_SECRET_KEY: z.string(),
	/** @info - Dev-only: fake account resolution when Paystack test-mode cannot resolve */
	PAYSTACK_DEV_RESOLVE_FALLBACK: z.string().optional(),
	/** @info - Kill switch for real payouts. Dev and staging hold LIVE Paystack
	 * keys, so an admin approve there would move real money: set "false" in
	 * non-prod envs. Absent/any other value = enabled. */
	WITHDRAWALS_TRANSFER_ENABLED: z.string().optional(),

	OPENAI_API_KEY: z.string(),
	DEEPSEEK_API_KEY: z.string().optional(),

	/** @info - Min cosine similarity before the tutor answers (else fallback) */
	AI_TUTOR_SIM_THRESHOLD: z.coerce.number().optional(),

	/** @info - Certificate executive director (interim until admin-managed) */
	CERT_DIRECTOR_NAME: z.string().optional(),
	CERT_DIRECTOR_SIGNATURE: z.string().optional(),

	ZEUS: z.string(),
	ATHENA: z.string(),

	ZOOM_ACCOUNT_ID: z.string().optional(),
	ZOOM_CLIENT_ID: z.string().optional(),
	ZOOM_CLIENT_SECRET: z.string().optional(),

	GOOGLE_REFRESH_TOKEN: z.string().optional(),

	/* @info - LiveKit (spec 19). Defaults match the local dev server
	 * (livekit dev defaults: devkey/secret). Prod/staging secrets come
	 * from deploy env; room prefix isolates shared instances. */
	LIVEKIT_URL: z.string().default("ws://127.0.0.1:7880"),
	LIVEKIT_PUBLIC_URL: z.string().optional(),
	LIVEKIT_API_KEY: z.string().default("devkey"),
	LIVEKIT_API_SECRET: z.string().default("secret"),
	LIVEKIT_ROOM_PREFIX: z.string().default(""),
	/* @info - Signs the guest door's invite tokens and lobby tickets. Deliberately
	 * its own key, not ENCRYPTION_KEY: rotating one must not open the other's
	 * secrets, and a short-lived ticket has a different blast radius. */
	LIVE_TICKET_SECRET: z.string().min(32),
});

export type EnvType = z.infer<typeof EnvSchema>;

let _env: EnvType;

try {
	_env = EnvSchema.parse(process.env) as EnvType;
} catch (e) {
	if (e instanceof ZodError) {
		for (const issue of e.issues) {
			const key = issue.path.join(".");
			console.log(`❌ ${key} is missing or invalid: ${issue.message}`);
		}
	} else {
		const message = e instanceof Error ? e.message : String(e);
		console.log(`Error occurred: ${message}`);
	}
	process.exit(1);
}

export const env = _env!;

console.log("[ENV] using environment file:", envFile);
