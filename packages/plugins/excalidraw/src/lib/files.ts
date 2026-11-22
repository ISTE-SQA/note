import { readFiles, writeFile } from "./scene.js";
import type { ContainerContext } from "@note/plugin-api";
import type { LoroDoc } from "loro-crdt";
import type { BinaryFileData, BinaryFiles, DataURL, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { FileId } from "@excalidraw/excalidraw/element/types";

/**
 * The pictures on the canvas.
 *
 * Excalidraw keeps an image as a base64 data URL in its scene, keyed by a file id the element points
 * at. Storing that in the CRDT would put a megabyte of base64 into a document that every peer holds in
 * memory, re-sends on every reconnect and keeps a history of — for a picture that never changes after
 * it is dropped. So the bytes go where every other byte in this product goes (§3.4): object storage,
 * through the platform, as a blob. The document holds `fileId -> blobId`, which is fifty characters.
 *
 * The two directions are deliberately not symmetrical in cost. {@link absorb} runs on every change and
 * has to be cheap and idempotent — it is called with the whole file table each time the pointer moves,
 * and almost always has nothing to do. {@link hydrate} runs when a scene arrives with images this
 * browser has not fetched yet.
 */
export class SceneFiles {
    /** File ids already in the document or on their way there, so a burst of changes uploads once. */
    private readonly handled = new Set<string>();
    /** File ids already handed to the editor, so a re-render does not re-fetch every picture. */
    private readonly delivered = new Set<string>();

    constructor(
        private readonly ctx: ContainerContext,
        private readonly doc: LoroDoc,
        private readonly api: ExcalidrawImperativeAPI
    ) {}

    /**
     * Uploads any picture the editor has that the document does not, and records where it went.
     *
     * A failure is logged and the id left un-handled, so the next change retries it. That is the right
     * shape for a dropped connection; it also means a genuinely unstorable file is retried on every
     * pointer move, which is noisy in the log and harmless on the canvas — the picture is still there
     * for the person who dropped it, it is simply not in the document yet.
     */
    absorb(files: BinaryFiles): void {
        const stored = readFiles(this.doc);
        for (const [fileId, file] of Object.entries(files)) {
            if (stored[fileId] || this.handled.has(fileId)) {
                continue;
            }
            this.handled.add(fileId);
            void this.upload(fileId, file);
        }
    }

    private async upload(fileId: string, file: BinaryFileData): Promise<void> {
        try {
            const blob = decodeDataUrl(file.dataURL, file.mimeType);
            const name = `${fileId}${extensionFor(file.mimeType)}`;
            const uploaded = await this.ctx.blobs.upload(
                this.ctx.containerId,
                new File([blob], name, { type: file.mimeType }),
                {
                    role: "image"
                }
            );
            writeFile(this.doc, fileId, { blobId: uploaded.id, mimeType: file.mimeType });
            this.doc.commit();
            this.delivered.add(fileId);
        } catch (error) {
            this.handled.delete(fileId);
            this.ctx.log.warn("could not store a picture from the canvas", { fileId, error: String(error) });
        }
    }

    /** Fetches every picture the document names and the editor does not have, and hands them over. */
    async hydrate(): Promise<void> {
        const have = new Set(Object.keys(this.api.getFiles()));
        const wanted = Object.keys(readFiles(this.doc)).filter(
            (fileId) => !have.has(fileId) && !this.delivered.has(fileId)
        );
        for (const fileId of wanted) {
            this.delivered.add(fileId);
        }
        const files = await loadFiles(this.ctx, this.doc, new Set(wanted), (fileId) => this.delivered.delete(fileId));
        const loaded = Object.values(files);
        if (loaded.length > 0) {
            this.api.addFiles(loaded);
        }
    }
}

/**
 * Reads pictures out of object storage into the shape Excalidraw wants, for whoever needs them: the
 * editor, through {@link SceneFiles.hydrate}, and the still preview, which renders a scene to SVG
 * without an editor anywhere near it.
 *
 * One failed picture is one missing picture, not a failed load: a drawing with a blob that has gone
 * missing still renders every stroke in it.
 */
export async function loadFiles(
    ctx: ContainerContext,
    doc: LoroDoc,
    only?: ReadonlySet<string>,
    onFailure?: (fileId: string) => void
): Promise<BinaryFiles> {
    const wanted = Object.entries(readFiles(doc)).filter(([fileId]) => !only || only.has(fileId));
    const loaded = await Promise.all(
        wanted.map(async ([fileId, file]): Promise<BinaryFileData | undefined> => {
            try {
                const bytes = await ctx.blobs.bytes(file.blobId, ctx.containerId);
                return {
                    id: fileId as FileId,
                    mimeType: file.mimeType as BinaryFileData["mimeType"],
                    dataURL: encodeDataUrl(bytes, file.mimeType),
                    created: Date.now()
                };
            } catch (error) {
                onFailure?.(fileId);
                ctx.log.warn("could not load a picture for the canvas", { fileId, error: String(error) });
                return undefined;
            }
        })
    );
    return Object.fromEntries(
        loaded.filter((file): file is BinaryFileData => file !== undefined).map((file) => [file.id, file])
    );
}

/**
 * `data:<mime>;base64,<...>` to bytes, by hand.
 *
 * `fetch(dataUrl)` is the one-liner for this and it is not available: a `data:` URL is a fetch like
 * any other as far as CSP is concerned, and `connect-src 'self'` (D4) does not name it.
 */
export function decodeDataUrl(dataUrl: string, mimeType: string): Blob {
    const comma = dataUrl.indexOf(",");
    const payload = comma === -1 ? "" : dataUrl.slice(comma + 1);
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: mimeType });
}

/** Bytes back to the data URL Excalidraw wants. Chunked, because `apply` on a megabyte overflows. */
export function encodeDataUrl(bytes: ArrayBuffer, mimeType: string): DataURL {
    const view = new Uint8Array(bytes);
    const chunk = 0x8000;
    let binary = "";
    for (let index = 0; index < view.length; index += chunk) {
        binary += String.fromCharCode(...view.subarray(index, index + chunk));
    }
    return `data:${mimeType};base64,${btoa(binary)}` as DataURL;
}

/** The file extension for a picture's type, or an empty string for a type this does not name. */
export function extensionFor(mimeType: string): string {
    const known: Record<string, string> = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "image/svg+xml": ".svg"
    };
    return known[mimeType] ?? "";
}
