import { ApiClient } from "@/lib/api";
import {
    createSearchController,
    defaultDebounceMs,
    toSearchQuery,
    type SearchController,
    type SearchRunner
} from "@/state/search";
import type { SearchHit, SearchQuery, SearchResponse } from "@note/protocol";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The query state behind the palette, the full view and the container picker. What is worth testing
 * here is not that a search returns something — the server suite owns that — but the bookkeeping the
 * three surfaces share: one request per burst of typing, nothing outstanding for a question the user
 * has already changed, and filters that survive the trip to the wire intact.
 */

const containerId = "01912f00-0000-7000-8000-000000000001";

function hit(id: string, title: string): SearchHit {
    return {
        containerId: id,
        type: "document",
        title,
        icon: null,
        path: [{ id: "01912f00-0000-7000-8000-0000000000ff", title: "Home", type: "directory" }],
        snippet: "a <mark>match</mark>",
        rank: 0.5,
        updatedAt: "2026-01-02T03:04:05.000Z",
        createdAt: "2026-01-02T03:04:05.000Z"
    };
}

/** A runner whose answers are handed out by the test, one call at a time. */
class Runner {
    readonly calls: { query: SearchQuery; signal: AbortSignal }[] = [];
    private readonly settlers: { resolve: (value: SearchResponse) => void; reject: (reason: unknown) => void }[] = [];

    readonly run: SearchRunner = (query, signal) =>
        new Promise<SearchResponse>((resolve, reject) => {
            this.calls.push({ query, signal });
            this.settlers.push({ resolve, reject });
        });

    answer(index: number, hits: SearchHit[], hasMore = false): Promise<void> {
        this.settlers[index]!.resolve({ hits, hasMore });
        return nextTick();
    }

    fail(index: number, reason: unknown): Promise<void> {
        this.settlers[index]!.reject(reason);
        return nextTick();
    }
}

let runner: Runner;
let controller: SearchController;

beforeEach(() => {
    vi.useFakeTimers();
    runner = new Runner();
    controller = createSearchController({ runner: runner.run, limit: 10 });
});

afterEach(() => {
    controller.dispose();
    vi.useRealTimers();
});

/** Types into the box and lets the debounce expire, the way a pause in typing does. */
async function type(term: string): Promise<void> {
    controller.term.value = term;
    await nextTick();
    await vi.advanceTimersByTimeAsync(defaultDebounceMs);
}

describe("query serialisation", () => {
    it("trims the term and leaves absent filters off the wire", () => {
        expect(toSearchQuery("  hello  ", { types: [] })).toEqual({ q: "hello", limit: 20, offset: 0 });
    });

    it("passes websearch syntax through untouched", () => {
        // Quoted phrases, `or` and the exclusion prefix are the query language (D6), not user error.
        expect(toSearchQuery('"exact phrase" or other -excluded', { types: [] }).q).toBe(
            '"exact phrase" or other -excluded'
        );
    });

    it("carries every filter, widening a date to the whole day it names", () => {
        const query = toSearchQuery(
            "notes",
            {
                types: ["document", "file"],
                containerId,
                from: "2026-03-01",
                to: "2026-03-31",
                createdFrom: "2019-01-01",
                createdTo: "2019-12-31"
            },
            { limit: 10, offset: 20 }
        );
        expect(query).toEqual({
            q: "notes",
            type: ["document", "file"],
            container: containerId,
            // Inclusive bounds: "to the 31st" has to include everything that happened on the 31st.
            from: "2026-03-01T00:00:00.000Z",
            to: "2026-03-31T23:59:59.999Z",
            // The second pair, on when a thing was made rather than when it last changed (ADR 0184).
            createdFrom: "2019-01-01T00:00:00.000Z",
            createdTo: "2019-12-31T23:59:59.999Z",
            limit: 10,
            offset: 20
        });
    });

    it("builds the repeated `type` parameter the API expects", async () => {
        const fetchMock = vi.fn(
            async (_url: string) =>
                new Response(JSON.stringify({ hits: [], hasMore: false }), {
                    headers: { "content-type": "application/json" }
                })
        );
        vi.stubGlobal("fetch", fetchMock);

        const api = new ApiClient();
        await api.search({
            q: 'a or "b c"',
            type: ["document", "file"],
            container: containerId,
            limit: 10,
            offset: 10
        });

        const url = fetchMock.mock.calls[0]![0];
        expect(url).toBe(
            `/api/search?q=a+or+%22b+c%22&type=document&type=file&container=${containerId}&limit=10&offset=10`
        );
        vi.unstubAllGlobals();
    });

    /**
     * **Every bound this client knows how to send**, because it sends them by naming them one at a
     * time — and a field added to `SearchQuery` that nobody names here is simply dropped between the
     * filter pill and the server. That is how `createdFrom` shipped and did nothing: the pill said
     * "Jan 1 – Jan 31", the request went out without it, and the answer was a list that looked like a
     * filter with nothing in range (ADR 0184).
     */
    it("sends all four date bounds, which is the half the filter pills cannot check", async () => {
        const fetchMock = vi.fn(
            async (_url: string) =>
                new Response(JSON.stringify({ hits: [], hasMore: false }), {
                    headers: { "content-type": "application/json" }
                })
        );
        vi.stubGlobal("fetch", fetchMock);

        const api = new ApiClient();
        await api.search({
            q: "",
            from: "2026-03-01T00:00:00.000Z",
            to: "2026-03-31T23:59:59.999Z",
            createdFrom: "2019-01-01T00:00:00.000Z",
            createdTo: "2019-12-31T23:59:59.999Z",
            limit: 20
        });

        const url = String(fetchMock.mock.calls[0]![0]);
        for (const bound of ["from", "to", "createdFrom", "createdTo"]) {
            expect(url).toContain(`${bound}=`);
        }
        vi.unstubAllGlobals();
    });
});

describe("debounce", () => {
    it("makes one request out of a burst of keystrokes", async () => {
        for (const term of ["n", "no", "not", "note"]) {
            controller.term.value = term;
            await nextTick();
            await vi.advanceTimersByTimeAsync(defaultDebounceMs / 3);
        }
        expect(runner.calls).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(defaultDebounceMs);
        expect(runner.calls).toHaveLength(1);
        expect(runner.calls[0]!.query.q).toBe("note");
    });

    it("asks nothing at all for a blank box, and empties what was there", async () => {
        await type("note");
        await runner.answer(0, [hit(containerId, "Notes")]);
        expect(controller.hits.value).toHaveLength(1);

        await type("   ");
        expect(runner.calls).toHaveLength(1);
        expect(controller.hits.value).toEqual([]);
        expect(controller.status.value).toBe("idle");
    });

    it("searches on a filter alone, with nothing typed", async () => {
        // "Every document changed this week" is a question the API answers with an empty `q`, and the
        // start page is where it is asked: pressing a filter pill has to be enough to get results.
        controller.filters.types = ["document"];
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);

        expect(runner.calls).toHaveLength(1);
        expect(runner.calls[0]!.query.q).toBe("");
        expect(runner.calls[0]!.query.type).toEqual(["document"]);
    });

    it("searches on a creation date alone, like any other filter", async () => {
        // The start page offers "made in March" beside "changed in March"; the first went unasked
        // because only the second counted as a filter.
        controller.filters.createdFrom = "2026-03-01";
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);

        expect(runner.calls).toHaveLength(1);
        expect(runner.calls[0]!.query.createdFrom).toBe("2026-03-01T00:00:00.000Z");
    });

    it("goes quiet again when the last filter is taken off an empty box", async () => {
        controller.filters.types = ["document"];
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);
        await runner.answer(0, [hit(containerId, "Notes")]);

        controller.filters.types = [];
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);

        expect(runner.calls).toHaveLength(1);
        expect(controller.hits.value).toEqual([]);
        expect(controller.status.value).toBe("idle");
    });

    it("re-runs when a filter changes, not only when the term does", async () => {
        await type("note");
        controller.filters.types = ["document"];
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);

        expect(runner.calls).toHaveLength(2);
        expect(runner.calls[1]!.query.type).toEqual(["document"]);
    });
});

describe("abort", () => {
    it("aborts the request in flight the moment the term changes", async () => {
        await type("note");
        expect(runner.calls[0]!.signal.aborted).toBe(false);

        controller.term.value = "notebook";
        await nextTick();
        // Aborted on the keystroke rather than when the new debounce expires: the answer on its way
        // is to a question that no longer exists.
        expect(runner.calls[0]!.signal.aborted).toBe(true);
        expect(runner.calls).toHaveLength(1);
    });

    it("never lets a superseded answer overwrite the current results", async () => {
        await type("note");
        await type("notebook");
        expect(runner.calls).toHaveLength(2);

        await runner.answer(1, [hit(containerId, "Notebook")]);
        // The first request resolves late — a slow query the browser had already given up on.
        await runner.answer(0, [hit("01912f00-0000-7000-8000-000000000009", "Stale")]);

        expect(controller.hits.value.map((entry) => entry.title)).toEqual(["Notebook"]);
    });

    it("does not report an aborted request as an error", async () => {
        await type("note");
        controller.term.value = "notebook";
        await nextTick();
        await runner.fail(0, new Error("The operation was aborted"));

        expect(controller.status.value).not.toBe("error");
        expect(controller.error.value).toBeUndefined();
    });

    it("reports a genuine failure", async () => {
        await type("note");
        await runner.fail(0, new Error("boom"));

        expect(controller.status.value).toBe("error");
        expect(controller.error.value).toBeTruthy();
    });

    it("abandons everything outstanding when disposed", async () => {
        await type("note");
        controller.dispose();
        expect(runner.calls[0]!.signal.aborted).toBe(true);

        controller.term.value = "another";
        await nextTick();
        await vi.advanceTimersByTimeAsync(defaultDebounceMs);
        expect(runner.calls).toHaveLength(1);
    });
});

describe("paging", () => {
    it("appends the next page at the offset the results have reached", async () => {
        await type("note");
        await runner.answer(0, [hit(containerId, "First")], true);

        controller.loadMore();
        expect(runner.calls[1]!.query.offset).toBe(1);
        expect(runner.calls[1]!.query.limit).toBe(10);

        await runner.answer(1, [hit("01912f00-0000-7000-8000-000000000002", "Second")], false);
        expect(controller.hits.value.map((entry) => entry.title)).toEqual(["First", "Second"]);
        expect(controller.hasMore.value).toBe(false);
    });

    it("does nothing when there is no next page", async () => {
        await type("note");
        await runner.answer(0, [hit(containerId, "Only")], false);

        controller.loadMore();
        expect(runner.calls).toHaveLength(1);
    });

    it("starts from the top again when the query changes under a paged result", async () => {
        await type("note");
        await runner.answer(0, [hit(containerId, "First")], true);
        controller.loadMore();
        await runner.answer(1, [hit("01912f00-0000-7000-8000-000000000002", "Second")], true);

        await type("notebook");
        expect(runner.calls[2]!.query.offset).toBe(0);
        await runner.answer(2, [hit("01912f00-0000-7000-8000-000000000003", "Fresh")], false);
        expect(controller.hits.value.map((entry) => entry.title)).toEqual(["Fresh"]);
    });
});
