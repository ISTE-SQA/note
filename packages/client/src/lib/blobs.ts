import type { Blob as BlobRecord, BlobSafety, CreateUploadRequest, UploadTicket } from "@note/protocol";

/**
 * The client half of the upload protocol (ADR 0005, Note.md §3.4).
 *
 * An upload is three steps and one of them does not go through the platform at all:
 *
 * 1. `POST /api/blobs` with the digest the browser computed — the platform checks the ACL and the
 *    quota, deduplicates, and hands back a presigned PUT (or nothing at all, if it already has these
 *    exact bytes).
 * 2. `PUT` straight to object storage. A 200 MB attachment must not travel through Node twice.
 * 3. `POST /api/blobs/:id/complete`, where the platform reads the object back and hashes it itself.
 *    Until that returns, the digest is a *claim*; afterwards it is a fact, and only then is the blob
 *    served or deduplicated against. That round trip is the whole reason content addressing here is
 *    not a content-substitution primitive.
 *
 * Everything is expressed against a small {@link BlobTransport} rather than against the `ApiClient`
 * singleton, so the dance can be tested without a session and without a bucket.
 */

export interface BlobRequestOptions {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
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
 */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Where the platform serves a blob's bytes. **Never a bucket URL** — this answers 302 to a short-lived
 * presigned one, and a redirect target is not re-checked against the Content Security Policy, which is
 * how `img-src 'self'` and bytes coming straight from object storage coexist (ADR 0005).
 *
 * It is only usable by a caller that can set headers, because the route is authenticated by the
 * bearer token. Anything the browser fetches on its own — an `<img>`, an `<a download>` — wants
 * {@link blobLink}, which is the same signature handed over rather than redirected to.
 */
export function blobContentUrl(blobId: string, containerId: string, options: { download?: boolean } = {}): string {
    const query = new URLSearchParams({ containerId });
    if (options.download) {
        query.set("download", "1");
    }
    return `/api/blobs/${encodeURIComponent(blobId)}/content?${query.toString()}`;
}

/**
 * The presigned URL itself, for an element to be pointed at.
 *
 * Fetched when something is about to be shown rather than held: it expires in minutes, and a URL that
 * has been sitting in a `src` attribute since the tab was opened is one that will quietly stop
 * working. The permission was checked when this was issued — which is also why the file plugin reads
 * *image* bytes through {@link fetchBlobBytes} instead, so that losing access takes effect at the
 * next render rather than whenever the signature lapses.
 */
export async function blobLink(
    transport: BlobTransport,
    blobId: string,
    containerId: string,
    options: { download?: boolean } = {}
): Promise<string> {
    const query = new URLSearchParams({ containerId });
    if (options.download) {
        query.set("download", "1");
    }
    const link = await transport.request<{ url: string; expiresAt: string }>(
        `/api/blobs/${encodeURIComponent(blobId)}/link?${query.toString()}`
    );
    return link.url;
}

export async function listContainerBlobs(transport: BlobTransport, containerId: string): Promise<BlobRecord[]> {
    return transport.request<BlobRecord[]>(`/api/containers/${encodeURIComponent(containerId)}/blobs`);
}

export async function getBlob(transport: BlobTransport, blobId: string, containerId: string): Promise<BlobRecord> {
    const query = new URLSearchParams({ containerId });
    return transport.request<BlobRecord>(`/api/blobs/${encodeURIComponent(blobId)}?${query.toString()}`);
}

export async function setBlobSafety(
    transport: BlobTransport,
    blobId: string,
    containerId: string,
    safety: BlobSafety
): Promise<BlobRecord> {
    const query = new URLSearchParams({ containerId });
    return transport.request<BlobRecord>(`/api/blobs/${encodeURIComponent(blobId)}?${query.toString()}`, {
        method: "PATCH",
        body: { safety }
    });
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
 * Steps one to three, in order. Resolves to a blob the platform has verified and will serve.
 *
 * A ticket with no `upload` means the instance already had these bytes: the reference has been
 * recorded, there is nothing to send, and there is nothing to verify either — the object was hashed
 * when whoever uploaded it first completed *their* upload.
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

    if (!ticket.upload) {
        options.onProgress?.({ loaded: file.size, total: file.size });
        return ticket.blob;
    }

    await putBytes(ticket.upload, bytes, options);

    return transport.request<BlobRecord>(`/api/blobs/${encodeURIComponent(ticket.blob.id)}/complete`, {
        method: "POST",
        body: { containerId: options.containerId },
        signal: options.signal
    });
}

/**
 * The PUT to object storage, with exactly the headers the signature was computed over — one extra or
 * one missing header and the bucket rejects it.
 *
 * `XMLHttpRequest` rather than `fetch`, because `fetch` still has no upload progress in any shipping
 * browser and a 200 MB attachment with no progress bar looks like a hung tab. Where there is no
 * `XMLHttpRequest` — Node, and therefore the unit tests — it falls back to `fetch` and simply reports
 * completion, which is the honest amount of progress a single unobservable request can offer.
 */
async function putBytes(
    upload: NonNullable<UploadTicket["upload"]>,
    bytes: ArrayBuffer,
    options: UploadOptions
): Promise<void> {
    if (typeof XMLHttpRequest === "undefined") {
        const response = await fetch(upload.url, {
            method: upload.method,
            headers: upload.headers,
            body: bytes,
            signal: options.signal
        });
        if (!response.ok) {
            throw new Error(`The upload was rejected by object storage (${response.status})`);
        }
        options.onProgress?.({ loaded: bytes.byteLength, total: bytes.byteLength });
        return;
    }

    await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(upload.method, upload.url, true);
        for (const [name, value] of Object.entries(upload.headers)) {
            xhr.setRequestHeader(name, value);
        }
        xhr.upload.addEventListener("progress", (event) => {
            options.onProgress?.({ loaded: event.loaded, total: event.lengthComputable ? event.total : bytes.byteLength });
        });
        xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
            } else {
                reject(new Error(`The upload was rejected by object storage (${xhr.status})`));
            }
        });
        xhr.addEventListener("error", () => reject(new Error("The upload could not reach object storage")));
        xhr.addEventListener("abort", () => reject(new Error("The upload was cancelled")));
        options.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
        xhr.send(bytes);
    });
}
