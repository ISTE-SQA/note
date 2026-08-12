import {
    CreateBucketCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * The only code in the system that talks to object storage (CLAUDE.md §4.1). Everything above it deals
 * in blob ids and presigned URLs; nothing else imports the S3 SDK, and no plugin, service token or
 * browser ever sees a credential.
 *
 * Objects are addressed by their content: `blobs/aa/bb/<sha256>`, sharded two levels so a bucket
 * listing stays usable at a million files. The same bytes uploaded by two people are one object, which
 * is also why an upload is only accepted once the platform has read it back and confirmed the digest.
 */
export class BlobStorage {
    private readonly client: S3Client;
    private readonly bucket: string;
    private readonly ttl: number;

    constructor(
        config: Config,
        private readonly log: Logger
    ) {
        this.bucket = config.S3_BUCKET;
        this.ttl = config.S3_PRESIGN_TTL;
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
     * A URL the browser may PUT the bytes to. The signature covers the content type and the length, so
     * a client that promised 4 MB of PDF cannot then upload 400 MB of something else.
     */
    async presignPut(key: string, contentType: string, size: number): Promise<{ url: string; expiresAt: Date }> {
        const url = await getSignedUrl(
            this.client,
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                ContentType: contentType,
                ContentLength: size
            }),
            { expiresIn: this.ttl }
        );
        return { url, expiresAt: new Date(Date.now() + this.ttl * 1000) };
    }

    /**
     * A URL the browser may GET the bytes from, with the disposition and type the platform decides
     * rather than the ones the bucket happens to have stored.
     *
     * This is what keeps the CSP intact: the client asks the API, the API answers `302` to this URL,
     * and a redirect target is not re-checked against the policy — so `img-src 'self'` holds while the
     * bytes still come straight from the bucket instead of through Node.
     */
    async presignGet(
        key: string,
        options: { contentType: string; filename: string; download: boolean }
    ): Promise<string> {
        // RFC 6266: an ASCII fallback plus the real name, so a non-ASCII filename survives.
        const ascii = options.filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
        const disposition =
            `${options.download ? "attachment" : "inline"}; filename="${ascii}"; ` +
            `filename*=UTF-8''${encodeURIComponent(options.filename)}`;
        return getSignedUrl(
            this.client,
            new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
                ResponseContentType: options.contentType,
                ResponseContentDisposition: disposition
            }),
            { expiresIn: this.ttl }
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

    /** The bytes, as a stream. Used to verify a digest and to extract text; never to serve a request. */
    async read(key: string): Promise<Readable> {
        const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
        return result.Body as Readable;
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
