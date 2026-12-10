import { type Readable, Transform } from "node:stream";
import {
	CopyObjectCommand,
	DeleteObjectCommand,
	type DeleteObjectCommandOutput,
	GetObjectCommand,
	type GetObjectCommandOutput,
	HeadObjectCommand,
	PutObjectCommand,
	type PutObjectCommandOutput,
	S3Client,
	type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "@/config";
import { TTL } from "@/constants";
import type { ImageProfile } from "@/helpers/image.helper";
import {
	derivativeMetadata,
	toWebp,
	withWebpExtension,
} from "@/helpers/image.helper";

interface UploadParams {
	key: string;
	body: Buffer | File;
	contentType: string;
	/** @info - Name a profile and the object is stored as a WebP derivative of it
	 *  (resized, EXIF-rotated, metadata dropped, cacheable). Absent means store the
	 *  bytes exactly as given, which is what private or already-processed content
	 *  needs. */
	imageProfile?: ImageProfile;
	/** @info - Only meaningful when the bytes are stored raw; a derivative carries
	 *  its own cache header. */
	cacheControl?: string;
}

/** @info - A stream whose length is known, so nothing is buffered in memory: the
 *  Drive ingest can be gigabytes. */
interface UploadStreamParams {
	key: string;
	body: Readable;
	contentType: string;
	contentLength: number;
	/** Called with the byte count as the body drains, for job progress. */
	onProgress?: (bytesSent: number) => void;
}

interface PresignedUploadParams {
	key: string;
	contentType: string;
	expiresIn?: number;
	cacheControl?: string;
	/** @info - Signed into the URL, so S3 refuses a body of any other length (forms files). */
	contentLength?: number;
	/** @info - The SDK leaves Content-Type unsigned by default, so a client may send any type. Set this
	 * to pin it to `contentType` (forms files). Off for existing callers, whose behaviour must not change. */
	signContentType?: boolean;
}

/** @info - The upload could not be read as an image. The caller answers 400:
 *  storing it would put something the app cannot render behind a public URL. */
export class UnreadableImageError extends Error {
	constructor() {
		super("unreadable image");
		this.name = "UnreadableImageError";
	}
}

interface PresignedDownloadParams {
	key: string;
	expiresIn?: number;
	/** @info - Recordings live in their own private bucket (spec fact 9), so the caller names
	 *  it rather than a second S3 service existing for one bucket difference. */
	bucket?: string;
	/** @info - Set for a download: `attachment; filename="..."` becomes an overridable
	 *  response header on the signed GET, so the object saves instead of streaming. */
	responseContentDisposition?: string;
	/** @info - Overrides the stored Content-Type on this signed GET (forms files: our verified type). */
	responseContentType?: string;
}

export class StorageService {
	private static instance: StorageService | null = null;
	private readonly client: S3Client;
	private readonly bucket: string;

	static getInstance(): StorageService {
		if (!StorageService.instance) {
			StorageService.instance = new StorageService();
		}
		return StorageService.instance;
	}

	private constructor() {
		const clientConfig: S3ClientConfig = {
			region: config.aws.region,
			/* @info - Drive hands back chunks smaller than S3's 8 KB minimum, and
			 * PutObject rejects them (InvalidChunkSizeError). Buffering to 64 KB
			 * fixes it without adding @aws-sdk/lib-storage. */
			requestStreamBufferSize: 64 * 1024,
			credentials: {
				accessKeyId: config.aws.accessKeyId,
				secretAccessKey: config.aws.secretAccessKey,
			},
		};

		if (config.aws.s3Endpoint) {
			clientConfig.endpoint = config.aws.s3Endpoint;
			clientConfig.forcePathStyle = true;
		}

		this.client = new S3Client(clientConfig);
		this.bucket = config.aws.s3Bucket;
	}

	upload = async ({
		key,
		body,
		contentType,
		imageProfile,
		cacheControl,
	}: UploadParams): Promise<PutObjectCommandOutput & { key: string }> => {
		const buffer =
			body instanceof File ? Buffer.from(await body.arrayBuffer()) : body;

		/* @info - A derivative is produced here, in the process that already holds
		 * the bytes, rather than in a separate Lambda: one command, one object, and
		 * the original never lands in the bucket. */
		const derived = imageProfile ? await toWebp(buffer, imageProfile) : null;
		if (imageProfile && !derived) throw new UnreadableImageError();
		const metadata = imageProfile ? derivativeMetadata(imageProfile) : null;

		/* @info - The key that was actually written. A derivative lands under a new
		 * extension, and the database stores keys rather than URLs, so the caller
		 * has to be told which one exists. */
		const writtenKey = derived ? withWebpExtension(key) : key;

		const command = new PutObjectCommand({
			Bucket: this.bucket,
			Key: writtenKey,
			Body: derived ?? buffer,
			ContentType: metadata?.contentType ?? contentType,
			...(metadata?.cacheControl || cacheControl
				? { CacheControl: metadata?.cacheControl ?? cacheControl }
				: {}),
		});
		const output = await this.client.send(command);
		return { ...output, key: writtenKey };
	};

	/** @info - Streams straight to S3. Single-part PutObject caps at 5 GB, which is
	 *  the limit the media jobs enforce before they start. */
	uploadStream = async ({
		key,
		body,
		contentType,
		contentLength,
		onProgress,
	}: UploadStreamParams): Promise<{
		key: string;
		output: PutObjectCommandOutput;
	}> => {
		/* @info - Bytes are counted in a pass-through, never with a `data` listener:
		 * a listener switches the source to flowing mode and swallows the chunks
		 * before S3 pipes them, which ended as IncompleteBody ("you did not provide
		 * the number of bytes specified by Content-Length"). */
		let sent = 0;
		const counted = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				sent += chunk.length;
				onProgress?.(sent);
				callback(null, chunk);
			},
		});
		/* @info - A failed source must fail the upload with its own reason: `.pipe`
		 * does not forward errors, so the only symptom was S3 answering
		 * IncompleteBody ("you did not provide the number of bytes"). */
		body.on("error", (error) => counted.destroy(error));
		body.pipe(counted);

		let output: PutObjectCommandOutput;
		try {
			output = await this.client.send(
				new PutObjectCommand({
					Bucket: this.bucket,
					Key: key,
					Body: counted,
					ContentType: contentType,
					ContentLength: contentLength,
				}),
			);
		} catch (error: any) {
			/* @info - S3 only says IncompleteBody; the byte counts are what say
			 * whether the source stopped short or S3 gave up first. */
			throw new Error(
				`Upload failed after ${sent} of ${contentLength} bytes: ${error?.message ?? error}`,
			);
		}

		if (contentLength && sent !== contentLength) {
			throw new Error(
				`Upload stopped at ${sent} of ${contentLength} bytes. The source closed early.`,
			);
		}

		return { key, output };
	};

	/** @info - The URL a student loads, so no key is ever handed to the browser. */
	publicUrl = (key: string) => `${config.cdn.url}${key}`;

	generatePresignedUploadUrl = async ({
		key,
		contentType,
		expiresIn = TTL.IN_AN_HOUR,
		cacheControl,
		contentLength,
		signContentType,
	}: PresignedUploadParams): Promise<{
		url: string;
		key: string;
		bucket: string;
	}> => {
		const command = new PutObjectCommand({
			Bucket: this.bucket,
			Key: key,
			ContentType: contentType,
			...(cacheControl ? { CacheControl: cacheControl } : {}),
			...(contentLength ? { ContentLength: contentLength } : {}),
		});
		const url = await getSignedUrl(this.client, command, {
			expiresIn,
			...(signContentType
				? { signableHeaders: new Set(["content-type"]) }
				: {}),
		});
		return { url, key, bucket: this.bucket };
	};

	generatePresignedDownloadUrl = async ({
		key,
		expiresIn = TTL.IN_AN_HOUR,
		bucket = this.bucket,
		responseContentDisposition,
		responseContentType,
	}: PresignedDownloadParams): Promise<string> => {
		const command = new GetObjectCommand({
			Bucket: bucket,
			Key: key,
			...(responseContentDisposition
				? { ResponseContentDisposition: responseContentDisposition }
				: {}),
			...(responseContentType
				? { ResponseContentType: responseContentType }
				: {}),
		});
		return getSignedUrl(this.client, command, { expiresIn });
	};

	get = async (key: string): Promise<GetObjectCommandOutput> => {
		const command = new GetObjectCommand({
			Bucket: this.bucket,
			Key: key,
		});
		return this.client.send(command);
	};

	/**
	 * @info - Deletes one object. The bucket defaults to the media bucket every other path
	 * uses; recordings live in their own bucket (and have their own 90-day lifecycle), so the
	 * caller passes it rather than a second service class existing for one bucket difference.
	 */
	delete = async (
		key: string,
		bucket: string = this.bucket,
	): Promise<DeleteObjectCommandOutput> => {
		const command = new DeleteObjectCommand({
			Bucket: bucket,
			Key: key,
		});
		return this.client.send(command);
	};

	/**
	 * @info - Size and type of a stored object, or null when it is not there. The `exists` below
	 * is always true (it tests the promise, not the result), so nothing new should use it.
	 */
	head = async (
		key: string,
	): Promise<{ size: number; contentType?: string } | null> => {
		try {
			const out = await this.client.send(
				new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
			);
			return { size: out.ContentLength ?? 0, contentType: out.ContentType };
		} catch (err) {
			const e = err as {
				name?: string;
				$metadata?: { httpStatusCode?: number };
			};
			if (e.name === "NotFound" || e.$metadata?.httpStatusCode === 404)
				return null;
			throw err;
		}
	};

	/** @info - Server-side copy inside the bucket; the bytes are snapshotted at the moment of the copy. */
	copy = async (fromKey: string, toKey: string): Promise<void> => {
		const encoded = fromKey.split("/").map(encodeURIComponent).join("/");
		await this.client.send(
			new CopyObjectCommand({
				Bucket: this.bucket,
				Key: toKey,
				CopySource: `${this.bucket}/${encoded}`,
			}),
		);
	};

	/** @info - The first bytes of an object, for the magic-byte check. */
	getRange = async (key: string, bytes: number): Promise<Uint8Array> => {
		const out = await this.client.send(
			new GetObjectCommand({
				Bucket: this.bucket,
				Key: key,
				Range: `bytes=0-${bytes - 1}`,
			}),
		);
		return (await out.Body?.transformToByteArray()) ?? new Uint8Array();
	};

	exists = async (key: string): Promise<boolean> => {
		const command = new HeadObjectCommand({
			Bucket: this.bucket,
			Key: key,
		});

		return !!this.client.send(command);
	};
}
