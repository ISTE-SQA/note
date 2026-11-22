import { url } from "@note/protocol";
import type { Blob as BlobRecord, BlobSafety, BlobSource, CreateUploadRequest, UploadTicket } from "@note/protocol";
import { sha256Hex } from "@note/ui/lib/sha256";

/**
 * The client half of the upload protocol (ADR 0005, Note.md §3.4).
 *
 * Two steps, both to this origin:
 *
 * 1. `POST /api/blobs` with the digest the browser computed — the platform checks the ACL and the
 *    quota, deduplicates, and answers with where to send the bytes (or with nothing to send, if it
 *    already has these exact bytes).
 * 2. `PUT` them there. The platform hashes them as they pass on their way to storage, and refuses the
 *    upload if the digest is not the one that was claimed. Until that returns the digest is a
 *    *claim*; afterwards it is a fact, and only then is the blob served or deduplicated against —
 *    which is the whole reason content addressing here is not a content-substitution primitive.
 *
 * The browser never learns that object storage exists. Everything is expressed against a small
 * {@link BlobTransport} rather than against the `ApiClient` singleton, so the exchange can be tested
 * without a session.
 */

export interface BlobRequestOptions {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    /** Housekeeping: gated in the apps, so a slow server cannot hold every connection (`api.ts`). */
    background?: boolean;
}

/**
 * The two things this module needs from the API client: authenticated JSON requests, and a token for
 * the one request it has to make by hand (fetching bytes, where the response is not JSON).
 *
 * `ApiClient` satisfies it structurally; nothing here imports it, which is what keeps this file
 * testable and keeps `lib/api.ts` from growing a blob section.
 */
export interface BlobTransport {
    request<T>(path: string, options?: BlobRequestOptions): Promise<T>;
    validToken(): Promise<string | undefined>;
}

export interface UploadProgress {
    loaded: number;
    total: number;
}

export interface UploadOptions {
    containerId: string;
    role?: string;
    safety?: BlobSafety;
    onProgress?(progress: UploadProgress): void;
    signal?: AbortSignal;
}

/**
 * Lowercase hex SHA-256 of a file's bytes — the content address, and the half of the protocol the
 * browser is responsible for.
 *
 * The whole file is read into memory: `crypto.subtle.digest` has no streaming form, and the
 * incremental alternative (a WASM hasher) would be a dependency and a second implementation of the
 * one thing the server also computes. That is affordable for the files a browser uploads by hand, and
 * it is the same buffer the PUT is about to send anyway.
 *
 * The digest comes from `@note/ui/lib/sha256` rather than from `crypto.subtle` directly because
 * `crypto.subtle` does not exist outside a secure context, and an instance served over plain HTTP
 * would otherwise fail every upload on a property of `undefined`.
 */
export { sha256Hex };

/**
 * Where the platform serves a blob's bytes. There is no other URL: the store is never addressed from
 * outside the server, so this origin is the whole of it.
 *
 * Safe to put straight into an `<img src>` or an `<a href download>`: those send the media cookie,
 * which the platform accepts for blob reads and for nothing else (ADR 0005).
 */
export function blobContentUrl(blobId: string, containerId: string, options: { download?: boolean } = {}): string {
    return url("blobContent", { id: blobId }, { containerId, ...(options.download && { download: "1" }) });
}

/**
 * **What this tab has just uploaded, kept in this tab for a while** (ADR 0227).
 *
 * A picture pasted into a page is uploaded and then, a moment later, drawn by the file's own viewer —
 * which asked the server for the blob's row and then downloaded the bytes it had just sent, two
 * round trips during which the space where the picture goes was an empty box of the wrong size. The
 * bytes were in this tab the whole time. So the file an upload sent is kept beside the row it came
 * back as, and {@link getBlob} and {@link fetchBlobBytes} answer from here for that blob through that
 * container: a just-pasted picture is drawn in the same frame its embed mounts.
 *
 * Only through the container it was uploaded into — that is the one this person has just proved they
 * may write, and so may read — and only for a few minutes and a bounded number of bytes, because this
 * is a shortcut over the server's answer and never a second copy of the instance. A `File` the person
 * picked is usually backed by the disk rather than by memory, so the bound mostly concerns pastes.
 */
export class RecentUploads {
    private readonly entries = new Map<string, { blob: BlobRecord; file: Blob; at: number }>();

    constructor(
        private readonly maxBytes = 64 * 1024 * 1024,
        private readonly maxAgeMs = 5 * 60 * 1000,
        private readonly now: () => number = Date.now
    ) {}

    remember(blob: BlobRecord, containerId: string, file: Blob): void {
        if (file.size > this.maxBytes) {
            return;
        }
        this.entries.set(key(blob.id, containerId), { blob, file, at: this.now() });
        // Oldest first, which is the order a `Map` keeps: the newest upload is the one being drawn.
        let total = 0;
        for (const entry of this.entries.values()) {
            total += entry.file.size;
        }
        for (const [name, entry] of this.entries) {
            if (total <= this.maxBytes) {
                break;
            }
            this.entries.delete(name);
            total -= entry.file.size;
        }
    }

    /** The row and the bytes, while they are still worth answering from. */
    get(blobId: string, containerId: string): { blob: BlobRecord; file: Blob } | undefined {
        const name = key(blobId, containerId);
        const entry = this.entries.get(name);
        if (!entry) {
            return undefined;
        }
        if (this.now() - entry.at > this.maxAgeMs) {
            this.entries.delete(name);
            return undefined;
        }
        return entry;
    }

    /** The flag changed, so the row kept here did too. */
    update(blob: BlobRecord, containerId: string): void {
        const entry = this.entries.get(key(blob.id, containerId));
        if (entry) {
            entry.blob = blob;
        }
    }

    clear(): void {
        this.entries.clear();
    }
}

function key(blobId: string, containerId: string): string {
    return `${blobId} ${containerId}`;
}

/** The one this tab keeps. Exported for the tests, which start each case without it. */
export const recentUploads = new RecentUploads();

/**
 * A blob's record for one container. An upload this tab made moments ago answers from
 * {@link recentUploads}; otherwise it is a background request, so it never queues ahead of the text.
 */
export async function getBlob(transport: BlobTransport, blobId: string, containerId: string): Promise<BlobRecord> {
    const recent = recentUploads.get(blobId, containerId);
    if (recent) {
        return recent.blob;
    }
    // A file's details are drawn after the text they sit in, never before it (2026-11-21).
    return transport.request<BlobRecord>(url("blob", { id: blobId }, { containerId }), { background: true });
}

/**
 * The container these bytes are an export of, or `null` — see `BlobService.exportedFrom`. What lets a
 * picture that came back through a mirror be drawn as the container it was rendered from.
 */
export async function blobSource(
    transport: BlobTransport,
    blobId: string,
    containerId: string
): Promise<string | null> {
    const answer = await transport.request<BlobSource>(url("blobSource", { id: blobId }, { containerId }));
    return answer.containerId;
}

/**
 * Sets a blob's safety flag through `PATCH /api/blobs/:id` and keeps {@link recentUploads} in step with
 * the answer, so a following {@link getBlob} does not serve the old flag.
 */
export async function setBlobSafety(
    transport: BlobTransport,
    blobId: string,
    containerId: string,
    safety: BlobSafety
): Promise<BlobRecord> {
    const blob = await transport.request<BlobRecord>(url("blob", { id: blobId }, { containerId }), {
        method: "PATCH",
        body: { safety }
    });
    recentUploads.update(blob, containerId);
    return blob;
}

/**
 * The bytes, as an `ArrayBuffer`, fetched with the user's access token.
 *
 * `fetch` follows the platform's 302 into the bucket by itself. Plugins have to come through here
 * because the token lives in the shell and is never handed across the plugin boundary.
 */
export async function fetchBlobBytes(
    transport: BlobTransport,
    blobId: string,
    containerId: string,
    options: { signal?: AbortSignal } = {}
): Promise<ArrayBuffer> {
    const recent = recentUploads.get(blobId, containerId);
    if (recent) {
        return recent.file.arrayBuffer();
    }
    const token = await transport.validToken();
    const response = await fetch(blobContentUrl(blobId, containerId), {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: options.signal
    });
    if (!response.ok) {
        throw new Error(`Could not read the file's contents (${response.status})`);
    }
    return response.arrayBuffer();
}

/**
 * Both steps, in order. Resolves to a blob that is **held**: verified by the platform in a browser,
 * or — in the desktop and Android apps — kept by the app on this machine and queued for delivery,
 * which answers the `PUT` itself (ADR 0227). `status` says which (`ready` or `pending`); the id is
 * final either way, and anything the server does with the bytes waits for them there.
 */
export async function uploadBlob(transport: BlobTransport, file: File, options: UploadOptions): Promise<BlobRecord> {
    const bytes = await file.arrayBuffer();
    const sha256 = await sha256Hex(bytes);

    const request: CreateUploadRequest = {
        containerId: options.containerId,
        sha256,
        size: file.size,
        contentType: file.type || "application/octet-stream",
        role: options.role ?? "content",
        safety: options.safety ?? "safe"
    };

    const ticket = await transport.request<UploadTicket>("/api/blobs", {
        method: "POST",
        body: request,
        signal: options.signal
    });

    const url = `${ticket.upload.url}?containerId=${encodeURIComponent(options.containerId)}`;
    const stored = await putBytes({ ...ticket.upload, url }, bytes, await transport.validToken(), options);
    recentUploads.remember(stored, options.containerId, file);
    return stored;
}

/**
 * The PUT that carries the bytes, and the blob the platform answers with once it has verified them.
 *
 * `XMLHttpRequest` rather than `fetch`, because `fetch` still has no upload progress in any shipping
 * browser and a 200 MB attachment with no progress bar looks like a hung tab. Where there is no
 * `XMLHttpRequest` — Node, and therefore the unit tests — it falls back to `fetch` and simply reports
 * completion, which is the honest amount of progress a single unobservable request can offer.
 */
async function putBytes(
    upload: UploadTicket["upload"],
    bytes: ArrayBuffer,
    token: string | undefined,
    options: UploadOptions
): Promise<BlobRecord> {
    const headers = { ...upload.headers, ...(token && { authorization: `Bearer ${token}` }) };

    if (typeof XMLHttpRequest === "undefined") {
        const response = await fetch(upload.url, {
            method: upload.method,
            headers,
            body: bytes,
            signal: options.signal
        });
        if (!response.ok) {
            throw new Error(`The upload was rejected (${response.status})`);
        }
        options.onProgress?.({ loaded: bytes.byteLength, total: bytes.byteLength });
        return (await response.json()) as BlobRecord;
    }

    return new Promise<BlobRecord>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(upload.method, upload.url, true);
        for (const [name, value] of Object.entries(headers)) {
            xhr.setRequestHeader(name, value);
        }
        xhr.upload.addEventListener("progress", (event) => {
            options.onProgress?.({
                loaded: event.loaded,
                total: event.lengthComputable ? event.total : bytes.byteLength
            });
        });
        xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                try {
                    resolve(JSON.parse(xhr.responseText) as BlobRecord);
                } catch {
                    reject(new Error("The upload finished but the platform's answer could not be read"));
                }
            } else {
                reject(new Error(`The upload was rejected (${xhr.status})`));
            }
        });
        xhr.addEventListener("error", () => reject(new Error("The upload could not reach the platform")));
        xhr.addEventListener("abort", () => reject(new Error("The upload was cancelled")));
        options.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
        xhr.send(bytes);
    });
}
