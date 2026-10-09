import {
    blobContentUrl,
    fetchBlobBytes,
    getBlob,
    RecentUploads,
    recentUploads,
    setBlobSafety,
    sha256Hex,
    uploadBlob,
    type BlobRequestOptions,
    type BlobTransport
} from "@/lib/blobs";
import type { Blob as BlobRecord, UploadTicket } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The client half of the upload protocol (ADR 0005). What is worth testing here is the
 * *order* — the digest is computed before anything is sent, the bytes go to a route on this origin
 * carrying the session's own credential, and the blob that comes back is the verified one — plus the
 * deduplication shortcut, which is the path where no bytes are sent at all.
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
    return { blob: blob({ status: "pending" }), upload };
}

/** What the platform answers with: a path on its own origin, never anything naming a bucket. */
const destination = {
    url: `/api/blobs/${blobId}/content`,
    method: "PUT" as const,
    headers: { "content-type": "text/plain" }
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    // Every case starts with a tab that has uploaded nothing; the cases about it say so.
    recentUploads.clear();
    // The upload route answers with the verified blob, which is what `uploadBlob` resolves to.
    fetchMock = vi.fn(
        async () =>
            new Response(JSON.stringify(blob()), { status: 200, headers: { "content-type": "application/json" } })
    );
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
    it("asks for a ticket with the digest, then PUTs the bytes to the platform", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));

        const file = new File(["abc"], "notes.txt", { type: "text/plain" });
        const result = await uploadBlob(api, file, { containerId });

        // One JSON call. The bytes are the second request, and it goes to this origin as well.
        expect(api.calls.map((call) => call.path)).toEqual(["/api/blobs"]);

        const created = api.calls[0].options?.body as Record<string, unknown>;
        expect(created).toMatchObject({
            containerId,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            size: 3,
            contentType: "text/plain",
            role: "content",
            safety: "safe"
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        // A relative path — nothing here knows an origin other than its own — carrying the container
        // the ACL is checked through and the session's bearer token.
        expect(url).toBe(`${destination.url}?containerId=${containerId}`);
        expect(url.startsWith("/api/")).toBe(true);
        expect(init.method).toBe("PUT");
        expect(init.headers).toEqual({ ...destination.headers, authorization: "Bearer a-token" });

        expect(result.status).toBe("ready");
    });

    it("carries the role and the safety flag the caller chose", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));

        await uploadBlob(api, new File(["abc"], "attachment.bin"), {
            containerId,
            role: "attachment",
            safety: "unsafe"
        });

        expect(api.calls[0].options?.body).toMatchObject({ role: "attachment", safety: "unsafe" });
    });

    it("defaults a typeless file to a byte stream rather than sending an empty content type", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));

        await uploadBlob(api, new File(["abc"], "mystery"), { containerId });

        expect(api.calls[0].options?.body).toMatchObject({ contentType: "application/octet-stream" });
    });

    it("reports an upload the platform refused rather than resolving to a pending blob", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));
        // What a digest mismatch looks like from here.
        fetchMock.mockResolvedValue(new Response(null, { status: 400 }));

        await expect(uploadBlob(api, new File(["abc"], "notes.txt"), { containerId })).rejects.toThrow(/400/);

        // Only the ticket request happened: a blob nobody verified stays `pending` and unserved.
        expect(api.calls).toHaveLength(1);
    });
});

describe("fetchBlobBytes", () => {
    it("reads the platform URL with the user's token", async () => {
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

/**
 * What this tab has just uploaded is read back from this tab (ADR 0227): a pasted picture's viewer
 * asks for the row and the bytes a moment after the upload, and both were already here.
 */
describe("recentUploads", () => {
    it("answers the row and the bytes of a fresh upload without asking the platform", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));
        await uploadBlob(api, new File(["abc"], "notes.txt", { type: "text/plain" }), { containerId });
        fetchMock.mockClear();
        const asked = api.calls.length;

        const row = await getBlob(api, blobId, containerId);
        const bytes = await fetchBlobBytes(api, blobId, containerId);

        expect(row.id).toBe(blobId);
        expect(new TextDecoder().decode(bytes)).toBe("abc");
        expect(api.calls).toHaveLength(asked);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("answers only through the container the bytes were uploaded into", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));
        await uploadBlob(api, new File(["abc"], "notes.txt"), { containerId });
        const elsewhere = "01912f00-0000-7000-8000-000000000002";
        api.answers.set(`GET /api/blobs/${blobId}`, blob({ safety: "unsafe" }));

        expect((await getBlob(api, blobId, elsewhere)).safety).toBe("unsafe");
        expect(api.calls.at(-1)?.path).toBe(`/api/blobs/${blobId}?containerId=${elsewhere}`);
    });

    it("keeps the flag a person changed", async () => {
        const api = new FakeApi();
        api.answers.set("POST /api/blobs", ticket(destination));
        await uploadBlob(api, new File(["abc"], "notes.txt"), { containerId });
        api.answers.set(`PATCH /api/blobs/${blobId}`, blob({ safety: "unsafe" }));

        await setBlobSafety(api, blobId, containerId, "unsafe");

        expect((await getBlob(api, blobId, containerId)).safety).toBe("unsafe");
    });

    it("forgets an upload after a while, and the oldest first when it is full", () => {
        let now = 0;
        const recent = new RecentUploads(10, 1000, () => now);
        recent.remember(blob({ id: "a" }), containerId, new Blob(["123456"]));
        recent.remember(blob({ id: "b" }), containerId, new Blob(["123456"]));
        // Twelve bytes against a limit of ten: the first one goes.
        expect(recent.get("a", containerId)).toBeUndefined();
        expect(recent.get("b", containerId)).toBeDefined();
        now = 1001;
        expect(recent.get("b", containerId)).toBeUndefined();
    });
});
