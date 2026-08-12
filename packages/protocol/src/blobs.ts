import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Blobs (Note.md §3.4, §7.2). Bytes live in object storage; this is everything the browser is allowed
 * to know about them.
 *
 * The browser never holds S3 credentials. It asks the platform for a presigned URL, uploads straight
 * to the bucket, and then asks the platform to confirm — at which point the platform reads the object
 * back and verifies the digest itself. Uploading through the API instead would put every byte of a
 * 200 MB attachment through Node for no gain; trusting the digest the uploader claims would let one
 * account decide what another account's file contains.
 */

export const blobSafetyLevels = ["safe", "unsafe"] as const;
export type BlobSafety = (typeof blobSafetyLevels)[number];

export const blobStatuses = ["pending", "ready"] as const;
export type BlobStatus = (typeof blobStatuses)[number];

export const blobExtractionStatuses = ["pending", "ready", "unsupported", "failed"] as const;
export type BlobExtractionStatus = (typeof blobExtractionStatuses)[number];

/** Lowercase hex SHA-256. The content address, and half of the object's key. */
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase hex sha-256");

export const blobSchema = z.object({
    id: idSchema,
    sha256: sha256Schema,
    size: z.number().int().nonnegative(),
    contentType: z.string(),
    status: z.enum(blobStatuses),
    safety: z.enum(blobSafetyLevels),
    /**
     * Whether the platform has text for these bytes. The text itself is not returned — it exists for
     * the search index and the agent, and a viewer that wants it can ask the search API.
     */
    extractionStatus: z.enum(blobExtractionStatuses),
    createdAt: z.iso.datetime()
});

export type Blob = z.infer<typeof blobSchema>;

/**
 * Step one of an upload. The digest is computed by the client before anything is sent, which is what
 * makes deduplication possible: a file the instance already has costs one round trip and no bytes.
 */
export const createUploadRequestSchema = z.object({
    /** The container the bytes will belong to. Requires `edit`, and is what the reference points at. */
    containerId: idSchema,
    sha256: sha256Schema,
    size: z.number().int().nonnegative(),
    contentType: z.string().min(1).max(255).default("application/octet-stream"),
    /** What a container holding several blobs means by this one. */
    role: z.string().min(1).max(60).default("content"),
    /**
     * Ingested content is unsafe until a human says otherwise (§3.4). A browser upload is a human
     * saying otherwise; a mail plugin storing an attachment passes `unsafe`.
     */
    safety: z.enum(blobSafetyLevels).default("safe")
});

export type CreateUploadRequest = z.infer<typeof createUploadRequestSchema>;

export const uploadTicketSchema = z.object({
    blob: blobSchema,
    /**
     * Absent when the instance already had these bytes: the reference has been recorded and there is
     * nothing to upload. Present otherwise, and valid for minutes rather than hours.
     */
    upload: z
        .object({
            url: z.url(),
            method: z.literal("PUT"),
            /** Send exactly these, or the signature will not match. */
            headers: z.record(z.string(), z.string()),
            expiresAt: z.iso.datetime()
        })
        .nullable()
});

export type UploadTicket = z.infer<typeof uploadTicketSchema>;

/** Step three: the bytes are in the bucket. The platform verifies them and makes the blob usable. */
export const completeUploadRequestSchema = z.object({
    containerId: idSchema
});

export type CompleteUploadRequest = z.infer<typeof completeUploadRequestSchema>;

/**
 * The `safe`/`unsafe` override (§7.2). Requires `edit` on a container that references the blob — the
 * flag travels with the bytes, so clearing it on a mail attachment clears it everywhere those exact
 * bytes appear, which is the intended meaning of "I have looked at this file".
 */
export const updateBlobRequestSchema = z.object({
    safety: z.enum(blobSafetyLevels)
});

export type UpdateBlobRequest = z.infer<typeof updateBlobRequestSchema>;

/**
 * A URL the browser may go to for the bytes, without carrying a credential of its own.
 *
 * The platform's own content route answers a 302, which is the right answer to a `fetch` — but a
 * `<a download>` and an `<img>` are navigations, and a navigation cannot send the `Authorization`
 * header the access token lives in (it lives in memory, not in a cookie, deliberately). So an
 * authorised caller asks for the presigned URL itself and points the element at that. It is the same
 * URL the redirect would have sent it to, minutes long and good for one object.
 */
export const blobLinkSchema = z.object({
    url: z.url(),
    expiresAt: z.iso.datetime()
});

export type BlobLink = z.infer<typeof blobLinkSchema>;

/** Every blob route names the container the caller is reading it through; that is what the ACL guards. */
export const blobAccessQuerySchema = z.object({
    containerId: idSchema
});

export const blobContentQuerySchema = blobAccessQuerySchema.extend({
    /** Ask for `Content-Disposition: attachment` rather than inline rendering. */
    download: z
        .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
        .transform((value) => value === true || value === "true" || value === "1")
        .default(false)
});
