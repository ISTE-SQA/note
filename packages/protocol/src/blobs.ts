import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Blobs. Bytes live in object storage; this is everything the browser is allowed
 * to know about them — which does not include that object storage exists (ADR 0005).
 *
 * Every byte travels through the platform, in both directions. The browser hashes a file, asks
 * whether the instance already has it, and if not `PUT`s it to a route on this origin; the platform
 * writes it through to the store while hashing it, and refuses it if the digest is not the one that
 * was claimed. Reading is the mirror image. The store's address, its credentials and any URL naming
 * it stay inside the server.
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
    /**
     * The id the caller has **already given** these bytes, when it had to give them one before it
     * could ask (ADR 0227).
     *
     * The desktop and Android apps keep a file on the machine the moment it is chosen and queue the
     * upload; the id is decided there and is in a container's config before the server hears of it.
     * Honoured as the row's id for bytes this instance has never had, and recorded as an alias of the
     * row for bytes it has. An id that already names *different* bytes is refused (409). Omitted, the
     * platform chooses, which is what every browser upload does.
     */
    id: idSchema.optional(),
    /** The container the bytes will belong to. Requires `edit`, and is what the reference points at. */
    containerId: idSchema,
    sha256: sha256Schema,
    size: z.number().int().nonnegative(),
    contentType: z.string().min(1).max(255).default("application/octet-stream"),
    /** What a container holding several blobs means by this one. */
    role: z.string().min(1).max(60).default("content"),
    /**
     * Ingested content is unsafe until a human says otherwise. A browser upload is a human
     * saying otherwise; a mail plugin storing an attachment passes `unsafe`.
     */
    safety: z.enum(blobSafetyLevels).default("safe")
});

export type CreateUploadRequest = z.infer<typeof createUploadRequestSchema>;

export const uploadTicketSchema = z.object({
    blob: blobSchema,
    /**
     * Where to send the bytes. Always a path on this origin — the platform is the only thing that ever
     * addresses object storage.
     *
     * Always present. It was nullable until 1.0.0, for an answer the platform had stopped giving: a
     * matching digest used to mean "the instance already has these, nothing to send", and the
     * reference was recorded on the strength of the hash alone. It is recorded on the strength of the
     * bytes now, which have to arrive and be compared before anything points at them — so every
     * ticket names somewhere to send them, and the branch that handled a ticket without one was dead
     * code on both sides of the wire.
     */
    upload: z.object({
        /** Relative on purpose: a client that had to be told an origin could be told the wrong one. */
        url: z.string().startsWith("/api/"),
        method: z.literal("PUT"),
        headers: z.record(z.string(), z.string())
    })
});

export type UploadTicket = z.infer<typeof uploadTicketSchema>;

/**
 * The `safe`/`unsafe` override. Requires `edit` on a container that references the blob — the
 * flag travels with the bytes, so clearing it on a mail attachment clears it everywhere those exact
 * bytes appear, which is the intended meaning of "I have looked at this file".
 */
export const updateBlobRequestSchema = z.object({
    safety: z.enum(blobSafetyLevels)
});

export type UpdateBlobRequest = z.infer<typeof updateBlobRequestSchema>;

/**
 * Somebody vouched for these bytes, or took it back (2026-12-14): the shell says `blob.safetyChanged`
 * to its plugins, as the window that made the change does. On `notify`, to the person who changed it
 * and to everybody the ACL guard lets read a container holding the file through a verified reference
 * (`BlobService.readersAmong`, the file's 500 newest homes). A reader reached only through an older
 * home learns it the next time the row is read.
 */
export const blobSafetyChangedSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("blobSafetyChanged"),
    blobId: idSchema,
    safety: z.enum(blobSafetyLevels)
});

export type BlobSafetyChanged = z.infer<typeof blobSafetyChangedSchema>;

/** Every blob route names the container the caller is reading it through; that is what the ACL guards. */
export const blobAccessQuerySchema = z.object({
    containerId: idSchema
});

/**
 * Where a blob came from, when it came from somewhere in here: the container it is an **export of**.
 *
 * `null` is the ordinary answer — most bytes are a file somebody uploaded — and it is also the answer
 * when the source exists and the caller may not read it. The two are deliberately the same shape: a
 * reader that could tell them apart would learn that a container it cannot see exists.
 */
export const blobSourceSchema = z.object({
    containerId: idSchema.nullable()
});

export type BlobSource = z.infer<typeof blobSourceSchema>;

export const blobContentQuerySchema = blobAccessQuerySchema.extend({
    /** Ask for `Content-Disposition: attachment` rather than inline rendering. */
    download: z
        .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
        .transform((value) => value === true || value === "true" || value === "1")
        .default(false)
});

/**
 * The `content-disposition` of `GET /api/blobs/:id/content`: `attachment` when `?download` asked to
 * save, `inline` otherwise, named after the container the bytes were asked through.
 *
 * Here rather than in the server because there are two answerers. The desktop's and the phone's
 * local copy answers the same URL from its own bytes (`packages/desktop/src/origin.ts`), and a bare
 * `attachment` from there is how a `.pptx` saved on Android arrived as `content.bin`: a WebView's
 * download carries no `download` attribute, so the header is the only place the name can come from.
 *
 * `filename` for the old parsers, ASCII with anything awkward replaced, and `filename*` for the real
 * name in UTF-8 (RFC 6266). Android's `URLUtil.guessFileName` reads neither once both are present —
 * it wants `filename=` last — which is why the Android app parses this header itself. Written by
 * hand rather than taken from a dependency because it is six lines.
 */
export function blobContentDisposition(
    title: string | undefined,
    fallback: string,
    download: boolean,
    contentType?: string
): string {
    const filename = withExtension(title?.trim() || fallback, contentType);
    const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return (
        `${download ? "attachment" : "inline"}; filename="${ascii}"; ` +
        `filename*=UTF-8''${encodeURIComponent(filename)}`
    );
}

/** The extension a saved file of a type should end in, for the types a person commonly saves. */
const extensionsByType: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "image/avif": "avif",
    "image/bmp": "bmp",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/csv": "csv",
    "application/json": "json",
    "application/zip": "zip",
    "audio/mpeg": "mp3",
    "video/mp4": "mp4",
    "video/webm": "webm"
};

/**
 * The extension a saved file of `contentType` should end in, without the dot (`image/png` → `png`),
 * or undefined for a type not in the list. Parameters are ignored and the match is case-insensitive.
 */
export function extensionForType(contentType: string | undefined): string | undefined {
    const type = contentType?.split(";")[0]?.trim().toLowerCase();
    return type ? extensionsByType[type] : undefined;
}

/**
 * A name that says what the file is. The name is the title of the container the bytes were asked
 * through, which for a file is usually its own name ("photo.png") but for a picture in a chat, a mail
 * or a page is that container's title ("Chat", a subject line): saved from the image viewer, a
 * screenshot arrived as `Chat`, with nothing to open it by. So a name with no extension gets the one
 * its type says; a name that has one, or a type not listed, is left alone.
 */
function withExtension(name: string, contentType: string | undefined): string {
    const extension = extensionForType(contentType);
    if (!extension || /\.[a-z0-9]{1,8}$/i.test(name)) {
        return name;
    }
    return `${name}.${extension}`;
}
