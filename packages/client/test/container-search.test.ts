import { api } from "@/state/auth";
import { registerContainerInstance } from "@/state/container-instances";
import {
    closeContainerSearch,
    containerSearchPanel,
    containerSearchPanelCount,
    openContainerSearch,
    peekContainerSearchPanel,
    resetContainerSearches,
    resizeContainerSearch,
    retainContainerSearches,
    searchPanelCollapseAt,
    searchPanelMaxWidth,
    searchPanelMinWidth,
    searchPanelWidth,
    toggleContainerSearch
} from "@/state/container-search";
import { rememberInstanceSettings } from "@/state/instance";
import type { ContainerContext, ContainerSearchHit, ContainerTypeImpl } from "@note/plugin-api";
import type { SearchHit, SearchQuery } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The state behind `Ctrl+F` (ADR 0059): which of the two sources answers, what belongs to one view,
 * and what closing a tab closes. The ranking and the ACL are the server suite's; what is worth
 * asserting here is the bookkeeping that the panel adds on top of both sources.
 */

const alpha = "01912f00-0000-7000-8000-0000000000a1";
const beta = "01912f00-0000-7000-8000-0000000000b2";

const releases: (() => void)[] = [];

/**
 * The instance's policy is module state, so it is set before every test rather than by whichever one
 * ran last. The refusing default is the honest starting point (ADR 0065), and saying it out loud also
 * means `ensureInstanceSettings` never reaches for a network that is not there.
 */
beforeEach(() => {
    rememberInstanceSettings({ upstreamSearch: false, updatedAt: null });
});

afterEach(() => {
    releases.splice(0).forEach((release) => release());
    resetContainerSearches();
    searchPanelWidth.value = 340;
    vi.restoreAllMocks();
});

function indexHit(id: string, title: string): SearchHit {
    return {
        containerId: id,
        type: "document",
        title,
        icon: null,
        path: [{ id: "01912f00-0000-7000-8000-0000000000ff", title: "Home", type: "directory" }],
        snippet: "a <mark>match</mark>",
        rank: 0.5,
        updatedAt: "2026-01-02T03:04:05.000Z"
    };
}

/** Stands a plugin instance up in a view, so the panel finds a provider there. */
function mountInstance(viewKey: string, containerId: string, impl: Partial<ContainerTypeImpl>): void {
    releases.push(
        registerContainerInstance({
            viewKey,
            containerId,
            type: "probe",
            ctx: { containerId } as unknown as ContainerContext,
            impl: { type: "probe", ...impl }
        })
    );
}

describe("a panel belongs to a view", () => {
    it("hands the same view the same panel", () => {
        const first = containerSearchPanel("tab:1", alpha);
        expect(containerSearchPanel("tab:1", alpha)).toBe(first);
        expect(containerSearchPanelCount()).toBe(1);
    });

    it("gives two views of one container two panels", () => {
        // The same document open in two panes searches independently — `state/view-state.ts`'s rule,
        // and the reason this is keyed by view rather than by container.
        const left = containerSearchPanel("tab:1", alpha);
        const right = containerSearchPanel("tab:2", alpha);
        expect(right).not.toBe(left);

        left.term.value = "invoices";
        expect(right.term.value).toBe("");
    });

    it("starts again when the tab's subject moves", () => {
        // `setTabContainer` re-points a tab — the agent's draft becoming a conversation (ADR 0052).
        // A panel that kept the old scope would answer a question about a container nobody is on.
        const before = containerSearchPanel("tab:1", alpha);
        before.term.value = "invoices";

        const after = containerSearchPanel("tab:1", beta);
        expect(after).not.toBe(before);
        expect(after.containerId).toBe(beta);
        expect(after.term.value).toBe("");
        expect(containerSearchPanelCount()).toBe(1);
    });

    it("does not create one just by asking whether there is one", () => {
        expect(peekContainerSearchPanel("tab:1")).toBeUndefined();
        expect(containerSearchPanelCount()).toBe(0);
    });
});

/**
 * The panel's filters (ADR 0059).
 *
 * Type and date, and not "inside" — the panel *is* the inside. What is worth asserting is the part
 * that is not obvious: the same filter has to mean the same thing on both halves of a list whose
 * second half comes from somebody else's server (ADR 0062), and where it cannot, the server is not
 * asked at all.
 */
describe("narrowing a panel's search", () => {
    function upstreamInstance(hits: ContainerSearchHit[]): void {
        /**
         * Upstream search is off on an instance nobody has configured (ADR 0065), and the panel
         * believes the refusing default until it has been told otherwise — so a test about *what the
         * upstream answered* has to say that this instance permits asking. It also sidesteps the
         * fetch, which is the other half of why it is here rather than in a mock.
         */
        rememberInstanceSettings({ upstreamSearch: true, updatedAt: null });
        mountInstance("tab:1", alpha, {
            async searchUpstream(): Promise<{ hits: ContainerSearchHit[]; truncated?: boolean }> {
                return { hits, truncated: true };
            }
        });
    }

    it("does not ask the upstream at all on an instance that does not allow it", async () => {
        vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        const asked = vi.fn(async () => ({ hits: [], truncated: false }));
        rememberInstanceSettings({ upstreamSearch: false, updatedAt: null });
        mountInstance("tab:1", alpha, { searchUpstream: asked });

        const panel = containerSearchPanel("tab:1", alpha);
        panel.term.value = "invoice";
        await panel.runNow();

        expect(asked).not.toHaveBeenCalled();
        // Said, rather than swallowed: a mirror whose upstream is never asked answers a strict subset
        // of what it holds, and the panel's other two notes are about exactly that kind of gap.
        expect(panel.upstreamForbidden.value).toBe(true);
        expect(panel.upstreamFailed.value).toBe(false);
    });

    it("passes the type and the dates to the index, with the container's scope untouched", async () => {
        const search = vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "invoices";
        panel.filters.types = ["mail-message"];
        panel.filters.from = "2026-08-01";
        await panel.runNow();

        const query = search.mock.calls.at(-1)![0] as SearchQuery;
        expect(query.container).toBe(alpha);
        expect(query.type).toEqual(["mail-message"]);
        // Widened to the whole day on the way out, which is `toSearchQuery`'s rule and not this one's.
        expect(query.from).toBe("2026-08-01T00:00:00.000Z");
    });

    it("narrows the upstream half by type as well, so the list means one thing", async () => {
        vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        upstreamInstance([
            { id: "u1", containerId: alpha, type: "mail-message", title: "a mail" },
            { id: "u2", containerId: alpha, type: "mail-folder", title: "a folder" }
        ]);
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "pipeline";
        panel.filters.types = ["mail-message"];
        await panel.runNow();

        // The server was asked without the filter — it has its own idea of a type — and the answer is
        // narrowed here, where a hit's own type is known exactly.
        expect(panel.hits.value.map((hit) => hit.id)).toEqual(["u1"]);
    });

    it("does not ask the server at all when the filter is a date", async () => {
        vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        // On, so that the reason under test is the date and not the policy: both would stop the call,
        // and the policy is checked first because it is the more fundamental of the two.
        rememberInstanceSettings({ upstreamSearch: true, updatedAt: null });
        let asked = 0;
        mountInstance("tab:1", alpha, {
            async searchUpstream(): Promise<{ hits: ContainerSearchHit[] }> {
                asked += 1;
                return { hits: [{ id: "u1", containerId: alpha, type: "mail-message", title: "a mail" }] };
            }
        });
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "pipeline";
        panel.filters.to = "2026-08-20";
        await panel.runNow();

        // `from`/`to` narrow by when the copy *here* last changed, and a mail on somebody's server has
        // no copy here. Asking anyway would put rows in the list the filter says should not be there.
        expect(asked).toBe(0);
        expect(panel.upstreamSkipped.value).toBe(true);
        expect(panel.hits.value).toEqual([]);
    });

    it("says nothing about the server once the date filter is gone", async () => {
        vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        upstreamInstance([{ id: "u1", containerId: alpha, type: "mail-message", title: "a mail" }]);
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "pipeline";
        panel.filters.from = "2026-08-01";
        await panel.runNow();
        expect(panel.upstreamSkipped.value).toBe(true);

        panel.filters.from = undefined;
        await panel.runNow();

        expect(panel.upstreamSkipped.value).toBe(false);
        expect(panel.hits.value.map((hit) => hit.id)).toEqual(["u1"]);
    });

    it("does not claim there is more on the server when the filter removed all of it", async () => {
        vi.spyOn(api, "search").mockResolvedValue({ hits: [], hasMore: false });
        upstreamInstance([{ id: "u1", containerId: alpha, type: "mail-folder", title: "a folder" }]);
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "pipeline";
        panel.filters.types = ["mail-message"];
        await panel.runNow();

        // "There is more on the server" under an empty section is a sentence about nothing.
        expect(panel.hits.value).toEqual([]);
        expect(panel.upstreamTruncated.value).toBe(false);
    });
});

describe("which source answers", () => {
    it("scopes the platform's search to the container, and asks for nothing else", async () => {
        const search = vi.spyOn(api, "search").mockResolvedValue({ hits: [indexHit(beta, "Beta")], hasMore: false });
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "invoices";
        await panel.runNow();

        const query = search.mock.calls[0]![0] as SearchQuery;
        // The whole of what makes this panel scoped: the API answers `container` with a recursive
        // walk of the subtree (`SearchService.subtreeFilter`).
        expect(query.container).toBe(alpha);
        expect(query.q).toBe("invoices");
        expect(panel.source.value).toBe("platform");
        expect(panel.hits.value.map((hit) => hit.title)).toEqual(["Beta"]);
    });

    it("prefers the mounted instance's own provider, and never asks the index", async () => {
        const search = vi.spyOn(api, "search");
        mountInstance("tab:1", alpha, {
            async *search(): AsyncGenerator<ContainerSearchHit> {
                yield { id: "a#1", containerId: alpha, type: "probe", title: "first" };
                yield { id: "a#2", containerId: alpha, type: "probe", title: "second" };
            }
        });
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "zibble";
        await panel.runNow();

        expect(panel.source.value).toBe("plugin");
        expect(panel.hits.value.map((hit) => hit.id)).toEqual(["a#1", "a#2"]);
        expect(panel.hasMore.value).toBe(false);
        expect(search).not.toHaveBeenCalled();
    });

    it("stops pulling at a page, and keeps the iterator open for the next one", async () => {
        let produced = 0;
        let closed = false;
        mountInstance("tab:1", alpha, {
            search(): AsyncIterable<ContainerSearchHit> {
                return {
                    [Symbol.asyncIterator]: () => ({
                        async next() {
                            produced += 1;
                            return {
                                done: false,
                                value: {
                                    id: `a#${produced}`,
                                    containerId: alpha,
                                    type: "probe",
                                    title: `hit ${produced}`
                                }
                            };
                        },

                        async return() {
                            closed = true;
                            return { done: true as const, value: undefined };
                        }
                    })
                };
            }
        });
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "zibble";
        await panel.runNow();

        // One page, not everything an endless provider would happily hand over.
        expect(panel.hits.value).toHaveLength(20);
        expect(panel.hasMore.value).toBe(true);

        await panel.loadMore();
        // Continued rather than restarted: asking again from the beginning would make a mirror
        // re-fetch everything it had already sent.
        expect(panel.hits.value).toHaveLength(40);
        expect(panel.hits.value[20]!.id).toBe("a#21");

        // And a new question closes the old iterator, so a provider holding a cursor can release it.
        panel.term.value = "something else";
        await panel.runNow();
        expect(closed).toBe(true);
    });

    it("asks nothing at all for an empty box", async () => {
        const search = vi.spyOn(api, "search");
        const panel = containerSearchPanel("tab:1", alpha);

        panel.term.value = "   ";
        await panel.runNow();

        expect(search).not.toHaveBeenCalled();
        expect(panel.status.value).toBe("idle");
        expect(panel.hits.value).toEqual([]);
    });
});

describe("opening and closing", () => {
    it("asks for the caret every time, including when it is already open", () => {
        const panel = openContainerSearch("tab:1", alpha);
        const first = panel.focusRequest.value;
        expect(panel.open.value).toBe(true);

        // The case a boolean cannot express: Mod+F pressed into a panel that is already showing.
        toggleContainerSearch("tab:1", alpha);
        expect(panel.open.value).toBe(true);
        expect(panel.focusRequest.value).toBe(first + 1);
    });

    it("keeps the term when it is closed", () => {
        const panel = openContainerSearch("tab:1", alpha);
        panel.term.value = "invoices";
        closeContainerSearch("tab:1");

        expect(panel.open.value).toBe(false);
        expect(containerSearchPanel("tab:1", alpha).term.value).toBe("invoices");
    });
});

describe("the edge", () => {
    it("closes this panel rather than resizing every one of them", () => {
        const panel = openContainerSearch("tab:1", alpha);
        const width = searchPanelWidth.value;

        resizeContainerSearch("tab:1", searchPanelCollapseAt - 1);

        expect(panel.open.value).toBe(false);
        // The width is shared; being open is not. Collapsing one view must not narrow the others.
        expect(searchPanelWidth.value).toBe(width);
    });

    it("clamps a width that is in range", () => {
        openContainerSearch("tab:1", alpha);

        resizeContainerSearch("tab:1", searchPanelMaxWidth + 200);
        expect(searchPanelWidth.value).toBe(searchPanelMaxWidth);

        resizeContainerSearch("tab:1", searchPanelCollapseAt + 1);
        expect(searchPanelWidth.value).toBe(searchPanelMinWidth);
    });

    it("reopens a closed panel when the edge is pulled back out", () => {
        const panel = openContainerSearch("tab:1", alpha);
        resizeContainerSearch("tab:1", 0);
        expect(panel.open.value).toBe(false);

        resizeContainerSearch("tab:1", 400);
        expect(peekContainerSearchPanel("tab:1")?.open.value).toBe(true);
        expect(searchPanelWidth.value).toBe(400);
    });
});

describe("retaining", () => {
    it("drops the panels of tabs that are no longer open", () => {
        containerSearchPanel("tab:1", alpha);
        containerSearchPanel("tab:2", beta);
        containerSearchPanel("pane:9", alpha);

        retainContainerSearches(new Set(["tab:1"]));

        expect(peekContainerSearchPanel("tab:1")).toBeDefined();
        expect(peekContainerSearchPanel("tab:2")).toBeUndefined();
        expect(peekContainerSearchPanel("pane:9")).toBeUndefined();
        expect(containerSearchPanelCount()).toBe(1);
    });

    it("keeps a nested view whose tab is still open", () => {
        // An embed inside a tab is keyed under it (`tab:1/<containerId>`), so what decides its fate
        // is the root, exactly as it is for view state.
        containerSearchPanel(`tab:1/${beta}`, beta);

        retainContainerSearches(new Set(["tab:1"]));
        expect(peekContainerSearchPanel(`tab:1/${beta}`)).toBeDefined();

        retainContainerSearches(new Set());
        expect(peekContainerSearchPanel(`tab:1/${beta}`)).toBeUndefined();
    });
});
