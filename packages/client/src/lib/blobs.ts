import type {
    Blob as BlobRecord,
    BlobSafety,
    BlobSource,
    CreateUploadRequest,
    UploadTicket
} from "@note/protocol";
import { sha256Hex } from "@note/ui/lib/sha256";

/**
 * The client half of the upload protocol (ADR 0005, ADR 0007, Note.md §3.4).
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
 * which the platform accepts for blob reads and for nothing else (ADR 0007).
 */
export function blobContentUrl(blobId: string, containerId: string, options: { download?: boolean } = {}): string {
    const query = new URLSearchParams({ containerId });
    if (options.download) {
        query.set("download", "1");
    }
    return `/api/blobs/${encodeURIComponent(blobId)}/content?${query.toString()}`;
}

export async function listContainerBlobs(transport: BlobTransport, containerId: string): Promise<BlobRecord[]> {
    return transport.request<BlobRecord[]>(`/api/containers/${encodeURIComponent(containerId)}/blobs`);
}

export async function getBlob(transport: BlobTransport, blobId: string, containerId: string): Promise<BlobRecord> {
    const query = new URLSearchParams({ containerId });
    return transport.request<BlobRecord>(`/api/blobs/${encodeURIComponent(blobId)}?${query.toString()}`);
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
    const query = new URLSearchParams({ containerId });
    const answer = await transport.request<BlobSource>(
        `/api/blobs/${encodeURIComponent(blobId)}/source?${query.toString()}`
    );
    return answer.containerId;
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
 * Both steps, in order. Resolves to a blob the platform has verified and will serve.
 *
 * A ticket with no `upload` means the instance already had these bytes: the reference has been
 * recorded, there is nothing to send, and there is nothing to verify either — the bytes were hashed
 * when whoever uploaded them first sent them.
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

    const url = `${ticket.upload.url}?containerId=${encodeURIComponent(options.containerId)}`;
    return putBytes({ ...ticket.upload, url }, bytes, await transport.validToken(), options);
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
    upload: NonNullable<UploadTicket["upload"]>,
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
            options.onProgress?.({ loaded: event.loaded, total: event.lengthComputable ? event.total : bytes.byteLength });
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
