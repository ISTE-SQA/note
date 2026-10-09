import { imageSize } from "./image";
import { isVideo, type FileConfig } from "./config";
import { videoFacts } from "./video";
import type { BlobApi, ContainerApi, ContainerContext, PluginLogger } from "@note/plugin-api";

/**
 * The container an upload is going into. Spelled out rather than passing a whole
 * {@link ContainerContext}, because {@link createFileContainer} works against a container that did not
 * exist when its context was built, and a context whose `container` ref points at the parent while its
 * id points at the child is a trap for the next reader.
 */
export interface UploadTarget {
    blobs: BlobApi;
    containers: ContainerApi;
    containerId: string;
}

/**
 * Turning a `File` the user chose into the container's content: upload the bytes, then point the
 * container at them.
 *
 * The order matters. The config is written **after** the platform has verified the digest, so a
 * container never references a blob that turned out not to be the bytes it was promised — a failed or
 * mismatched upload leaves the container exactly as empty as it was, which is a state the view already
 * knows how to render.
 */
export async function attachFile(
    target: UploadTarget,
    file: File,
    onProgress?: (progress: { loaded: number; total: number }) => void
): Promise<FileConfig> {
    // Measured before the upload, while the file is in hand: a viewer that knows a picture's shape
    // holds the space open instead of jumping when the bytes land (see `imageSize`).
    const [blob, size, video] = await Promise.all([
        target.blobs.upload(target.containerId, file, { role: "content", onProgress }),
        imageSize(file),
        posterFor(target, file)
    ]);
    const config: FileConfig = {
        blobId: blob.id,
        filename: file.name,
        contentType: blob.contentType,
        size: blob.size,
        ...(size ?? {}),
        ...(video ?? {})
    };
    // The title is the file name (§7.2). Renaming the container afterwards is allowed and does not
    // change `filename`, so a download keeps its extension.
    await target.containers.update(target.containerId, { title: file.name, config: { ...config } });
    return config;
}

/**
 * A video's size and a still from it, the still uploaded beside it under the role `poster`.
 *
 * Alongside the video's own upload rather than after it, and by the same `upload` every other byte
 * goes through, so whatever that does with a file — the platform's digest, the desktop's copy — it
 * does with this one too. Nothing here can fail the upload: a video this browser cannot read, or a
 * still that does not arrive, is a video without one (see `videoFacts`).
 */
async function posterFor(
    target: UploadTarget,
    file: File
): Promise<Pick<FileConfig, "width" | "height" | "posterBlobId"> | undefined> {
    if (!isVideo(file.type, file.name)) {
        return undefined;
    }
    const facts = await videoFacts(file);
    if (!facts) {
        return undefined;
    }
    const size = { width: facts.width, height: facts.height };
    if (!facts.poster) {
        return size;
    }
    try {
        const still = new File([facts.poster], `${file.name.replace(/\.[^.]+$/, "")} (poster).jpg`, {
            type: "image/jpeg"
        });
        const poster = await target.blobs.upload(target.containerId, still, { role: "poster" });
        return { ...size, posterBlobId: poster.id };
    } catch {
        return size;
    }
}

/**
 * The `file.create` capability: bytes in, a new file container out.
 *
 * This exists so that the shell's sidebar — and later a mail plugin saving an attachment — can turn a
 * dropped file into a container without knowing that this plugin exists, let alone how a file
 * container is put together. It is the platform's cross-plugin call (§2.5), not an import.
 */
export async function createFileContainer(
    ctx: ContainerContext,
    parentId: string,
    file: File
): Promise<{ containerId: string }> {
    const created = await ctx.containers.create({ parentId, type: "file", title: file.name });
    try {
        await attachFile({ blobs: ctx.blobs, containers: ctx.containers, containerId: created.id }, file);
    } catch (error) {
        // A container that will never have bytes is worse than no container: it is a row the user has
        // to notice and delete. Undoing it is best-effort — if the cleanup fails too, the empty
        // container is at least something they can see and remove.
        await ctx.containers.remove(created.id).catch(() => undefined);
        throw error;
    }
    return { containerId: created.id };
}

/** What a caller may pass as `bytes`. A `File` already carries its own name and type; the rest do not. */
type ByteSource = File | Blob | ArrayBuffer | Uint8Array;

function isByteSource(value: unknown): value is ByteSource {
    return value instanceof Blob || value instanceof ArrayBuffer || value instanceof Uint8Array;
}

/**
 * Coerces the capability's arguments into a `File`. Capability arguments are `unknown` by contract —
 * the platform routes them and never inspects them — so this is where they stop being a claim.
 */
export function fileFromArgs(args: unknown, log: PluginLogger): File {
    const record = (args ?? {}) as { bytes?: unknown; name?: unknown; type?: unknown };
    if (!isByteSource(record.bytes)) {
        throw new Error("file.create needs `bytes`: a File, a Blob, an ArrayBuffer or a Uint8Array");
    }
    if (record.bytes instanceof File && typeof record.name !== "string") {
        return record.bytes;
    }
    const named = typeof record.name === "string" ? record.name.trim() : "";
    if (!named) {
        log.warn("file.create was called without a name; the container will be titled Untitled");
    }
    const type =
        typeof record.type === "string" && record.type
            ? record.type
            : record.bytes instanceof Blob && record.bytes.type
              ? record.bytes.type
              : "application/octet-stream";
    // A `Uint8Array` may be backed by a `SharedArrayBuffer`, which a `File` cannot hold; copying it
    // into a plain one is both the fix and the only way to be sure the caller cannot mutate the bytes
    // out from under an upload that is already in flight.
    const part: BlobPart = record.bytes instanceof Uint8Array ? new Uint8Array(record.bytes) : record.bytes;
    return new File([part], named || "Untitled", { type });
}

/** The parent the new container goes under: the caller's `parentId`, or the container it routed by. */
export function parentFromArgs(args: unknown, ctx: ContainerContext): string {
    const record = (args ?? {}) as { parentId?: unknown };
    return typeof record.parentId === "string" && record.parentId ? record.parentId : ctx.containerId;
}
