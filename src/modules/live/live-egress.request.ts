import {
	EncodedFileType,
	EncodingOptionsPreset,
	FileOutput,
	Output,
	S3Upload,
	StartEgressRequest,
	StorageConfig,
	TemplateSource,
} from "livekit-server-sdk";
import { config } from "@/config";

/**
 * @info - The exact `StartEgress` request a recording sends (D11 of the guest-door
 * spec). It lives apart from the client call so the shape can be asserted without a
 * mocked module and without LiveKit: a test that mocks the client cannot see the
 * request it was handed.
 */

/** @info - Request-level storage, once: every output of the request shares it. A
 *  `StorageConfig` instance, not a plain object, because the SDK serialises the class. */
const recordingStorage = (): StorageConfig =>
	new StorageConfig({
		provider: {
			case: "s3",
			value: new S3Upload({
				accessKey: config.aws.accessKeyId,
				secret: config.aws.secretAccessKey,
				region: config.aws.region,
				bucket: config.recordings.bucket,
				/* @info - AWS proper needs no endpoint; a local/emulated S3 does. */
				...(config.aws.s3Endpoint
					? { endpoint: config.aws.s3Endpoint, forcePathStyle: true }
					: {}),
			}),
		},
	});

export const recordingStartRequest = (
	roomName: string,
	filepath: string,
): StartEgressRequest =>
	new StartEgressRequest({
		roomName,
		/* @info - The composite template, one file, 1080p30 H.264: an MP4 a browser plays
		 * without a transcode step. */
		source: {
			case: "template",
			value: new TemplateSource({ layout: "grid" }),
		},
		encoding: {
			case: "preset",
			value: EncodingOptionsPreset.H264_1080P_30,
		},
		outputs: [
			new Output({
				config: {
					case: "file",
					value: new FileOutput({ fileType: EncodedFileType.MP4, filepath }),
				},
			}),
		],
		storage: recordingStorage(),
	});
