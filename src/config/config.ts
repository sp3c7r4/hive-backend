import { env } from "./env";

export const config = {
	jwt: {
		privateKey: env.JWT_PRIVATE_KEY,
		publicKey: env.JWT_PUBLIC_KEY,
		expiresIn: env.JWT_EXPIRES_IN,
		issuer: env.JWT_ISSUER,
	},

	db: {
		uri: env.POSTGRES_URI,
		name: env.POSTGRES_DB_NAME,
		user: env.POSTGRES_USER,
		password: env.POSTGRES_PASSWORD,
		host: env.POSTGRES_HOST,
		port: env.POSTGRES_PORT,
	},

	mail: {
		domain: env.MAIL_DOMAIN,
		/* @info - Flipping the provider is configuration, never a code change. */
		provider: (env.MAIL_PROVIDER ?? "resend") as "ses" | "resend",
	},

	redis: {
		uri: env.REDIS_URI,
		channelPrefix: env.REDIS_CHANNEL_PREFIX,
	},

	server: {
		hostname: env.HOSTNAME,
		port: env.PORT,
		serverDomain: env.SERVER_DOMAIN,
		rootDomain: env.ROOT_DOMAIN,
		origins: env.ORIGINS,
		logo: {
			dark: env.DARK_LOGO,
			light: env.LIGHT_LOGO,
		},
	},
	frontendUrl: env.FRONTEND_URL,
	/* @info - Every link in an email must be absolute and carry a scheme. ROOT_DOMAIN
	 * is stored as a bare host ("tryhive.app"), and a bare host in an href is a dead
	 * button in Gmail and Outlook, which is what users were clicking. FRONTEND_URL is
	 * the app, scheme included, so every person-facing link is built from this. */
	siteUrl: env.FRONTEND_URL.replace(/\/+$/, ""),
	deployEnv: env.DEPLOY_ENV,
	/* @info - "container" = the converter image consumes the media queue. */
	mediaWorker: env.MEDIA_WORKER,
	googleDriveRedirectUri:
		env.GOOGLE_DRIVE_REDIRECT_URI ??
		`http://localhost:${env.PORT}/api/v1/google-drive/callback`,

	encryption: {
		key: env.ENCRYPTION_KEY,
	},

	aws: {
		region: env.AWS_REGION,
		accessKeyId: env.AWS_ACCESS_KEY_ID,
		secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
		bedrockApiKey: env.AWS_BEDROCK_API_KEY,
		s3Bucket: env.AWS_S3_BUCKET,
		s3Url: `https://${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com/`,
		s3Endpoint: env.AWS_S3_ENDPOINT,
		resend: {
			apiKey: env.RESEND_API_KEY,
			domain: env.RESEND_DOMAIN,
		},
	},

	recordings: {
		/** @info - The private bucket session recordings land in (phase 5). */
		bucket: env.RECORDINGS_BUCKET,
		/** @info - D-P5-7: the prefix names the environment, so a dev bug cannot write a
		 * prod key into the one shared bucket. Defaulted rather than required: an absent
		 * variable must never mean an unprefixed (prod-looking) key. */
		keyPrefix:
			env.RECORDING_KEY_PREFIX ??
			(env.NODE_ENV === "production"
				? "prod"
				: env.NODE_ENV === "staging"
					? "staging"
					: "dev"),
	},
	cdn: {
		url: env.CDN_URL,
	},

	google: {
		clientId: env.GOOGLE_CLIENT_ID,
		clientSecret: env.GOOGLE_CLIENT_SECRET,
		redirectUri: env.GOOGLE_REDIRECT_URI,
		refreshToken: env.GOOGLE_REFRESH_TOKEN,
	},

	zoom: {
		accountId: env.ZOOM_ACCOUNT_ID,
		clientId: env.ZOOM_CLIENT_ID,
		clientSecret: env.ZOOM_CLIENT_SECRET,
	},

	github: {
		clientId: env.GITHUB_CLIENT_ID,
		clientSecret: env.GITHUB_CLIENT_SECRET,
	},

	telegram: {
		apiId: env.TELEGRAM_API_ID,
		apiHash: env.TELEGRAM_API_HASH,
	},

	facebook: {
		clientId: env.FACEBOOK_CLIENT_ID,
		clientSecret: env.FACEBOOK_CLIENT_SECRET,
		configId: env.FACEBOOK_CONFIG_ID?.trim() || undefined,
	},

	paystack: {
		secret: env.PAYSTACK_SECRET_KEY,
		devResolveFallback: env.PAYSTACK_DEV_RESOLVE_FALLBACK === "true",
		/** @info - Payout kill switch: only an explicit "false" disables the
		 * transfer. A missing value stays ENABLED so prod keeps paying out even
		 * if the var never lands there. */
		withdrawalsTransferEnabled:
			(env.WITHDRAWALS_TRANSFER_ENABLED ?? "true").toLowerCase() !== "false",
	},

	certificates: {
		/** @info - Executive director block on certificate images */
		directorName: env.CERT_DIRECTOR_NAME || "Executive Director",
		directorSignature: env.CERT_DIRECTOR_SIGNATURE,
	},

	ai: {
		apiKey: env.OPENAI_API_KEY,
		models: {
			ZEUS: env.ZEUS,
			ATHENA: env.ATHENA,
		},
		/** @info - Course tutor: DeepSeek + retrieval threshold */
		deepseekApiKey: env.DEEPSEEK_API_KEY,
		deepseekModel: "deepseek-v4-flash",
		/** @info - Image grading model (-exp release; degrade gracefully on failure) */
		visionModel: "deepseek-v4-flash-vision-exp",
		simThreshold: env.AI_TUTOR_SIM_THRESHOLD ?? 0.35,
	},

	livekit: {
		url: env.LIVEKIT_URL,
		publicUrl: env.LIVEKIT_PUBLIC_URL || env.LIVEKIT_URL,
		apiKey: env.LIVEKIT_API_KEY,
		apiSecret: env.LIVEKIT_API_SECRET,
		roomPrefix: env.LIVEKIT_ROOM_PREFIX,
		/* @info - Dedicated to the guest door; see EnvSchema. */
		ticketSecret: env.LIVE_TICKET_SECRET,
	},

	env: env.NODE_ENV,
	getEnvUrl: () => {
		return config.env === "development"
			? `http://127.0.0.1:${config.server.port}`
			: `https://${config.server.serverDomain}`;
	},
};
