import {
    CreateBucketCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * The only code in the system that talks to object storage (CLAUDE.md §4.1). Everything above it deals
 * in blob ids and streams; nothing else imports the S3 SDK, and **nothing outside this process ever
 * addresses the bucket at all** — no credential, no signature, no URL (ADR 0007).
 *
 * Objects are addressed by their content: `blobs/aa/bb/<sha256>`, sharded two levels so a bucket
 * listing stays usable at a million files. The same bytes uploaded by two people are one object.
 */
export class BlobStorage {
    private readonly client: S3Client;
    private readonly bucket: string;

    constructor(
        config: Config,
        private readonly log: Logger
    ) {
        this.bucket = config.S3_BUCKET;
        this.client = new S3Client({
            endpoint: config.S3_ENDPOINT,
            region: config.S3_REGION,
            forcePathStyle: config.S3_FORCE_PATH_STYLE,
            credentials: {
                accessKeyId: config.S3_ACCESS_KEY_ID,
                secretAccessKey: config.S3_SECRET_ACCESS_KEY
            }
        });
    }

    /** The object key for a digest. Pure, so a migration could recompute every key from the table. */
    static key(sha256: string): string {
        return `blobs/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
    }

    /**
     * Creates the bucket if it is missing. Development convenience only — a production bucket is
     * provisioned with a lifecycle policy and access rules that this would not reproduce — so it is
     * called from the dev boot path and logs rather than throws.
     *
     * There is deliberately no CORS rule to set: the browser never speaks to the bucket, so there is
     * no origin to allow.
     */
    async ensureBucket(): Promise<void> {
        try {
            await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
            this.log.info({ bucket: this.bucket }, "created the object storage bucket");
        } catch (error) {
            const name = (error as { name?: string }).name;
            if (name === "BucketAlreadyOwnedByYou" || name === "BucketAlreadyExists") {
                return;
            }
            this.log.warn({ err: error, bucket: this.bucket }, "could not ensure the bucket exists");
        }
    }

    /**
     * Streams an upload into the bucket.
     *
     * `size` is required rather than convenient: without a known length the SDK falls back to a
     * multipart upload, which buffers parts in this process — the one thing a streaming path exists to
     * avoid. The length is the one the ticket was issued for, so a client that sends a different number
     * of bytes fails here instead of storing something nobody agreed to.
     */
    async write(key: string, body: Readable, contentType: string, size: number): Promise<void> {
        await this.client.send(
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: body,
                ContentType: contentType,
                ContentLength: size
            })
        );
    }

    /** Size and type of an object, or undefined if it is not there. */
    async head(key: string): Promise<{ size: number; contentType: string } | undefined> {
        try {
            const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
            return { size: result.ContentLength ?? 0, contentType: result.ContentType ?? "application/octet-stream" };
        } catch (error) {
            if ((error as { name?: string }).name === "NotFound") {
                return undefined;
            }
            throw error;
        }
    }

    /**
     * The bytes, as a stream, optionally a byte range of them.
     *
     * The `Range` header is passed through rather than interpreted: the store already knows how to
     * answer a range, and re-implementing the parsing here would be a second opinion about a header
     * with more edge cases than it looks. What comes back is reported verbatim to the caller, which is
     * what lets a media element seek without this route understanding seeking.
     */
    async read(
        key: string,
        range?: string
    ): Promise<{
        body: Readable;
        contentLength?: number;
        contentRange?: string;
        contentType?: string;
    }> {
        const result = await this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range && { Range: range }) })
        );
        return {
            body: result.Body as Readable,
            ...(result.ContentLength !== undefined && { contentLength: result.ContentLength }),
            ...(result.ContentRange !== undefined && { contentRange: result.ContentRange }),
            ...(result.ContentType !== undefined && { contentType: result.ContentType })
        };
    }

    /** Writes bytes the platform itself produced — a render's output, a thumbnail. */
    async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
        await this.client.send(
            new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType })
        );
    }

    async delete(key: string): Promise<void> {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    }

    close(): void {
        this.client.destroy();
    }
}
