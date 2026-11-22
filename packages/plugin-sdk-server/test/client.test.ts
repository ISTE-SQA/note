import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginApiError, PluginServiceClient, type FetchLike } from "../src/index.js";

/**
 * The client is pure logic around an injected `fetch`, so nothing here touches the network. Backoff
 * runs on fake timers: the point of the retry tests is *which* call happens and *when*, and waiting
 * out real delays would only make the suite slow enough that nobody runs it.
 */

interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
}

type Handler = () => Response | Promise<Response>;

function stubFetch(handlers: Handler[]): { fetch: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    const fetch: FetchLike = (url, init) => {
        const handler = handlers[calls.length];
        calls.push({
            url,
            method: init?.method ?? "GET",
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: typeof init?.body === "string" ? init.body : undefined
        });
        if (!handler) {
            throw new Error(`unexpected request ${calls.length}: ${url}`);
        }
        return Promise.resolve(handler());
    };
    return { fetch, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers }
    });
}

function apiError(code: string, status: number, headers: Record<string, string> = {}): Response {
    return json({ error: { code, message: `boom ${status}` } }, status, headers);
}

const container = {
    id: "c1",
    type: "document",
    pluginId: "dev.note.document",
    parentId: null,
    sortKey: "a0",
    title: "Notes",
    icon: null,
    ownerId: "u1",
    config: null,
    hasChildren: false,
    permission: "edit",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null
};

/**
 * Attaches a handler *before* the timers are advanced. A promise that rejects while nothing is
 * listening is an unhandled rejection, and vitest — rightly — fails the run over one.
 */
function settle<T>(promise: Promise<T>): Promise<unknown> {
    return promise.then(
        (value) => value as unknown,
        (error: unknown) => error
    );
}

function makeClient(fetch: FetchLike, retry: Record<string, number> = {}): PluginServiceClient {
    return new PluginServiceClient({
        baseUrl: "https://note.example.com/",
        token: "svc_token_value",
        fetch,
        retry: { baseDelayMs: 100, maxDelayMs: 1000, attempts: 4, ...retry }
    });
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("happy path", () => {
    it("fetches a container with the service token", async () => {
        const { fetch, calls } = stubFetch([() => json(container)]);
        const client = makeClient(fetch);

        const result = await client.getContainer("c1");

        expect(result).toEqual(container);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe("https://note.example.com/api/containers/c1");
        expect(calls[0]!.headers.authorization).toBe("Bearer svc_token_value");
        // GETs are safe to repeat as-is; only mutations carry a key.
        expect(calls[0]!.headers["idempotency-key"]).toBeUndefined();
    });

    it("builds the children query and omits absent parameters", async () => {
        const { fetch, calls } = stubFetch([() => json({ items: [container], nextCursor: null })]);
        const client = makeClient(fetch);

        const page = await client.listChildren("c1", { limit: 50, includeDeleted: false });

        expect(page.items).toHaveLength(1);
        expect(calls[0]!.url).toBe("https://note.example.com/api/containers/c1/children?limit=50&includeDeleted=false");
    });

    it("pages through every child", async () => {
        const { fetch, calls } = stubFetch([
            () => json({ items: [container], nextCursor: "c1" }),
            () => json({ items: [{ ...container, id: "c2" }], nextCursor: null })
        ]);
        const client = makeClient(fetch);

        const ids: string[] = [];
        for await (const child of client.iterateChildren("root")) {
            ids.push(child.id);
        }

        expect(ids).toEqual(["c1", "c2"]);
        expect(calls[1]!.url).toContain("after=c1");
    });

    it("treats 204 as an empty result", async () => {
        const { fetch, calls } = stubFetch([() => new Response(null, { status: 204 })]);
        const client = makeClient(fetch);

        await expect(client.deleteContainer("c1")).resolves.toBeUndefined();
        expect(calls[0]!.method).toBe("DELETE");
    });

    /*
     * The bug this exists for: a mirror re-uploading bytes the instance already holds skipped the
     * PUT, because the ticket's blob came back `ready` — which says somebody has these bytes, not that
     * *this* container may read them. The reference the ticket wrote stays unverified until the bytes
     * arrive and match, and an unverified reference is served to nobody, so the chat message that
     * should have drawn an appointment drew `invite.ics` instead.
     */
    it("sends the bytes even when the instance already holds them", async () => {
        const blob = { id: "b1", sha256: "abc", size: 3, contentType: "text/calendar", status: "ready" };
        const { fetch, calls } = stubFetch([
            () => json({ blob, upload: { url: "/api/blobs/b1/content", method: "PUT", headers: {} } }),
            () => json({ ...blob, status: "ready" })
        ]);
        const client = makeClient(fetch);

        await client.uploadBlob("c1", new Uint8Array([1, 2, 3]), { contentType: "text/calendar" });

        expect(calls).toHaveLength(2);
        expect(calls[1]!.method).toBe("PUT");
        expect(calls[1]!.url).toBe("https://note.example.com/api/blobs/b1/content?containerId=c1");
    });

    it("reports a plugin id mismatch instead of using the wrong scope", async () => {
        const { fetch } = stubFetch([() => json({ pluginId: "dev.note.mail", containerTypes: ["mail"] })]);
        const client = new PluginServiceClient({
            baseUrl: "https://note.example.com",
            token: "svc_token_value",
            pluginId: "dev.note.document",
            fetch
        });

        await expect(client.whoami()).rejects.toMatchObject({ code: "forbidden", status: 403 });
    });
});

describe("retry policy", () => {
    it("never retries a 403", async () => {
        const { fetch, calls } = stubFetch([() => apiError("forbidden", 403)]);
        const client = makeClient(fetch);

        const result = settle(client.getContainer("c1"));
        await vi.advanceTimersByTimeAsync(10_000);

        const error = await result;
        expect(error).toBeInstanceOf(PluginApiError);
        expect(error).toMatchObject({ code: "forbidden", status: 403 });
        expect(calls).toHaveLength(1);
    });

    it("finds nothing for a 404 and still throws for anything else", async () => {
        const { fetch } = stubFetch([
            () => apiError("not_found", 404),
            () => json(container),
            () => apiError("forbidden", 403)
        ]);
        const client = makeClient(fetch);

        await expect(client.findContainer("gone")).resolves.toBeUndefined();
        await expect(client.findContainer("c1")).resolves.toEqual(container);
        const refused = settle(client.findContainer("c1"));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await refused).toMatchObject({ code: "forbidden", status: 403 });
    });

    it("retries a 500 and returns the eventual success", async () => {
        const { fetch, calls } = stubFetch([() => apiError("internal", 500), () => json(container)]);
        const client = makeClient(fetch);

        const promise = client.getContainer("c1");
        await vi.advanceTimersByTimeAsync(10_000);

        await expect(promise).resolves.toEqual(container);
        expect(calls).toHaveLength(2);
    });

    it("retries a transport failure", async () => {
        const { fetch, calls } = stubFetch([
            () => {
                throw new TypeError("fetch failed");
            },
            () => json(container)
        ]);
        const client = makeClient(fetch);

        const promise = client.getContainer("c1");
        await vi.advanceTimersByTimeAsync(10_000);

        await expect(promise).resolves.toEqual(container);
        expect(calls).toHaveLength(2);
    });

    it("gives up after the configured number of attempts", async () => {
        const { fetch, calls } = stubFetch([
            () => apiError("internal", 500),
            () => apiError("internal", 500),
            () => apiError("internal", 500)
        ]);
        const client = makeClient(fetch, { attempts: 3 });

        const result = settle(client.getContainer("c1"));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toMatchObject({ code: "internal", status: 500 });
        expect(calls).toHaveLength(3);
    });

    it("waits exactly as long as Retry-After asks", async () => {
        const { fetch, calls } = stubFetch([
            () => apiError("rate_limited", 429, { "retry-after": "2" }),
            () => json(container)
        ]);
        const client = makeClient(fetch);

        const promise = client.getContainer("c1");
        await vi.advanceTimersByTimeAsync(1900);
        // Backoff alone would have fired long ago; the header wins.
        expect(calls).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(200);
        await expect(promise).resolves.toEqual(container);
        expect(calls).toHaveLength(2);
    });

    it("refuses a Retry-After longer than the ceiling rather than holding the call open", async () => {
        const { fetch, calls } = stubFetch([() => apiError("rate_limited", 429, { "retry-after": "600" })]);
        const client = makeClient(fetch, { maxRetryAfterMs: 60_000 });

        const result = settle(client.getContainer("c1"));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toMatchObject({ code: "rate_limited", status: 429 });
        expect(calls).toHaveLength(1);
    });

    it("never retries a POST that may have been applied", async () => {
        // A create that answers 500 might still have created the container. Until the platform dedupes
        // on the idempotency key, one honest failure beats a duplicate nothing will clean up.
        const { fetch, calls } = stubFetch([() => apiError("internal", 500)]);
        const client = makeClient(fetch);

        const result = settle(client.createContainer({ type: "document", parentId: null, title: "New" }));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toMatchObject({ code: "internal", status: 500 });
        expect(calls).toHaveLength(1);
    });

    it("never retries a POST that failed in transport", async () => {
        const { fetch, calls } = stubFetch([
            () => {
                throw new TypeError("fetch failed");
            }
        ]);
        const client = makeClient(fetch);

        const result = settle(client.createContainer({ type: "document", parentId: null }));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toMatchObject({ code: "network", status: 0 });
        expect(calls).toHaveLength(1);
    });

    it("still retries a POST that was refused rather than applied", async () => {
        // 429 and 408 mean the request never ran, so repeating it cannot duplicate anything.
        const { fetch, calls } = stubFetch([
            () => apiError("rate_limited", 429, { "retry-after": "1" }),
            () => json(container)
        ]);
        const client = makeClient(fetch);

        const promise = client.createContainer({ type: "document", parentId: null });
        await vi.advanceTimersByTimeAsync(2000);

        await expect(promise).resolves.toEqual(container);
        expect(calls).toHaveLength(2);
    });

    it("retries a move, which is a POST only because it is not CRUD", async () => {
        const { fetch, calls } = stubFetch([() => apiError("internal", 500), () => json(container)]);
        const client = makeClient(fetch);

        const promise = client.moveContainer("c1", { parentId: null });
        await vi.advanceTimersByTimeAsync(10_000);

        await expect(promise).resolves.toEqual(container);
        expect(calls).toHaveLength(2);
    });

    it("keeps one idempotency key across the retries of a single mutation", async () => {
        const { fetch, calls } = stubFetch([() => apiError("internal", 503), () => json(container)]);
        const client = makeClient(fetch);

        const promise = client.updateContainer("c1", { title: "Renamed" });
        await vi.advanceTimersByTimeAsync(10_000);

        await expect(promise).resolves.toEqual(container);
        const key = calls[0]!.headers["idempotency-key"];
        expect(key).toBeTruthy();
        expect(calls[1]!.headers["idempotency-key"]).toBe(key);
        expect(calls[0]!.body).toBe(JSON.stringify({ title: "Renamed" }));
    });

    it("stops retrying when the caller aborts", async () => {
        const controller = new AbortController();
        const { fetch, calls } = stubFetch([
            () => {
                controller.abort();
                return apiError("internal", 500);
            }
        ]);
        const client = makeClient(fetch);

        const result = settle(client.getContainer("c1", controller.signal));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toMatchObject({ status: 500 });
        expect(calls).toHaveLength(1);
    });
});
