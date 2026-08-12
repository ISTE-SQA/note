import {
    blobContentUrl,
    fetchBlobBytes,
    setBlobSafety,
    sha256Hex,
    uploadBlob,
    type BlobRequestOptions,
    type BlobTransport
} from "@/lib/blobs";
import type { Blob as BlobRecord, UploadTicket } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The client half of the upload protocol (ADR 0005). What is worth testing here is the *order* — the
 * digest is computed before anything is sent, the bytes go to the bucket and not through the API, and
 * the container is never told about a blob the platform has not confirmed — plus the deduplication
 * shortcut, which is the one path where two of those three steps do not happen at all.
 */

const containerId = "01912f00-0000-7000-8000-000000000001";
const blobId = "01912f00-0000-7000-8000-0000000000ff";

interface Call {
    path: string;
    options: BlobRequestOptions | undefined;
}

class FakeApi implements BlobTransport {
    readonly calls: Call[] = [];
    readonly answers = new Map<string, unknown>();

    async request<T>(path: string, options?: BlobRequestOptions): Promise<T> {
        this.calls.push({ path, options });
        const key = `${options?.method ?? "GET"} ${path.split("?")[0]}`;
        if (!this.answers.has(key)) {
            throw new Error(`unexpected request: ${key}`);
        }
        return this.answers.get(key) as T;
    }

    async validToken(): Promise<string | undefined> {
        return "a-token";
    }
}

function blob(overrides: Partial<BlobRecord> = {}): BlobRecord {
    return {
        id: blobId,
        sha256: "a".repeat(64),
        size: 5,
        contentType: "text/plain",
        status: "ready",
        safety: "safe",
        extractionStatus: "pending",
        createdAt: "2026-08-12T00:00:00.000Z",
        ...overrides
    };
}

function ticket(upload: UploadTicket["upload"]): UploadTicket {
    return { blob: blob({ status: upload ? "pending" : "ready" }), upload };
}

const presigned = {
    url: "https://bucket.example/blobs/aa/bb/cc?signature=x",
    method: "PUT" as const,
    headers: { "content-type": "text/plain", "x-amz-checksum": "abc" },
    expiresAt: "2026-08-12T00:05:00.000Z"
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("sha256Hex", () => {
    it("is the lowercase hex digest the protocol asks for", async () => {
        // The well-known SHA-256 of "abc", so a broken encoding cannot pass by agreeing with itself.
        const digest = await sha256Hex(new TextEncoder().encode("abc").buffer as ArrayBuffer);
        expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    });
});

describe("blobContentUrl", () => {
    it("points at the platform and names the container the ACL is checked through", () => {
        expect(blobContentUrl(blobId, containerId)).toBe(`/api/blobs/${blobId}/content?containerId=${containerId}`);
    });

    it("asks for an attachment disposition when downloading", () => {
        expect(blobContentUrl(blobId, containerId, { download: true })).toContain("download=1");
    });
});

describe("uploadBlob", () => {
    it("asks for a ticket with the digest, PUTs to the bucket, then completes", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(presigned));
        api.answers.set(`POST /api/blobs/${blobId}/complete`, blob());

        const file = new File(["abc"], "notes.txt", { type: "text/plain" });
        const result = await uploadBlob(api, file, { containerId });

        expect(api.calls.map((call) => call.path)).toEqual(["/api/blobs", `/api/blobs/${blobId}/complete`]);

        const created = api.calls[0].options?.body as Record<string, unknown>;
        expect(created).toMatchObject({
            containerId,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            size: 3,
            contentType: "text/plain",
            role: "content",
            safety: "safe"
        });

        // The bytes went straight to object storage, with exactly the headers that were signed.
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(presigned.url);
        expect(init.method).toBe("PUT");
        expect(init.headers).toEqual(presigned.headers);

        expect(result.status).toBe("ready");
    });

    it("sends nothing at all when the instance already had these bytes", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(null));

        const progress: number[] = [];
        const result = await uploadBlob(api, new File(["abc"], "notes.txt"), {
            containerId,
            onProgress: ({ loaded }) => progress.push(loaded)
        });

        // No PUT, and no `complete`: the object was hashed when whoever uploaded it first finished.
        expect(fetchMock).not.toHaveBeenCalled();
        expect(api.calls).toHaveLength(1);
        expect(result.id).toBe(blobId);
        expect(progress).toEqual([3]);
    });

    it("carries the role and the safety flag the caller chose", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(null));

        await uploadBlob(api, new File(["abc"], "attachment.bin"), {
            containerId,
            role: "attachment",
            safety: "unsafe"
        });

        expect(api.calls[0].options?.body).toMatchObject({ role: "attachment", safety: "unsafe" });
    });

    it("defaults a typeless file to a byte stream rather than sending an empty content type", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(null));

        await uploadBlob(api, new File(["abc"], "mystery"), { containerId });

        expect(api.calls[0].options?.body).toMatchObject({ contentType: "application/octet-stream" });
    });

    it("does not complete an upload the bucket rejected", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(presigned));
        fetchMock.mockResolvedValue(new Response(null, { status: 403 }));

        await expect(uploadBlob(api, new File(["abc"], "notes.txt"), { containerId })).rejects.toThrow(/403/);

        // Only the ticket request happened: a blob nobody confirmed stays `pending` and unserved.
        expect(api.calls).toHaveLength(1);
    });
});

describe("fetchBlobBytes", () => {
    it("reads the platform URL with the user's token and lets the redirect do the rest", async () => {
        const api = new FakeApi();
        fetchMock.mockResolvedValue(new Response(new TextEncoder().encode("abc")));

        const bytes = await fetchBlobBytes(api, blobId, containerId);

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(blobContentUrl(blobId, containerId));
        expect(init.headers).toEqual({ authorization: "Bearer a-token" });
        expect(new TextDecoder().decode(bytes)).toBe("abc");
    });

    it("fails loudly rather than handing a viewer an error page to parse", async () => {
        const api = new FakeApi();
        fetchMock.mockResolvedValue(new Response(null, { status: 404 }));

        await expect(fetchBlobBytes(api, blobId, containerId)).rejects.toThrow(/404/);
    });
});

describe("setBlobSafety", () => {
    it("patches the blob through the container the caller can prove access to", async () => {
        const api = new FakeApi();
        api.answers.set(`PATCH /api/blobs/${blobId}`, blob({ safety: "safe" }));

        await setBlobSafety(api, blobId, containerId, "safe");

        expect(api.calls[0].path).toBe(`/api/blobs/${blobId}?containerId=${containerId}`);
        expect(api.calls[0].options).toMatchObject({ method: "PATCH", body: { safety: "safe" } });
    });
});
