import {
    closeContainerSearch,
    containerSearchPanel,
    containerSearchPanelCount,
    openContainerSearch,
    peekContainerSearchPanel,
    resetContainerSearches,
    resizeContainerSearch,
    searchPanelCollapseAt,
    searchPanelMaxWidth,
    searchPanelMinWidth,
    searchPanelWidth,
    retainContainerSearches,
    toggleContainerSearch
} from "@/state/container-search";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The bookkeeping behind `Ctrl+F` (ADR 0059). The query itself is `state/search.ts`'s and is tested
 * there; what is worth asserting here is what the panel adds to it — that it belongs to one view, that
 * it stays pointed at the container its view is showing, and that closing a tab closes what it held.
 */

const alpha = "01912f00-0000-7000-8000-0000000000a1";
const beta = "01912f00-0000-7000-8000-0000000000b2";

afterEach(() => {
    resetContainerSearches();
    searchPanelWidth.value = 340;
});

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

        left.controller.term.value = "invoices";
        expect(right.controller.term.value).toBe("");
    });

    it("scopes every search to the container the view is showing", () => {
        expect(containerSearchPanel("tab:1", alpha).controller.filters.containerId).toBe(alpha);
    });

    it("starts again when the tab's subject moves", () => {
        // `setTabContainer` re-points a tab — the agent's draft becoming a conversation (ADR 0052).
        // A panel that kept the old filter would answer a question about a container nobody is on.
        const before = containerSearchPanel("tab:1", alpha);
        before.controller.term.value = "invoices";

        const after = containerSearchPanel("tab:1", beta);
        expect(after).not.toBe(before);
        expect(after.controller.filters.containerId).toBe(beta);
        expect(after.controller.term.value).toBe("");
        expect(containerSearchPanelCount()).toBe(1);
    });

    it("does not create one just by asking whether there is one", () => {
        expect(peekContainerSearchPanel("tab:1")).toBeUndefined();
        expect(containerSearchPanelCount()).toBe(0);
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
        panel.controller.term.value = "invoices";
        closeContainerSearch("tab:1");

        expect(panel.open.value).toBe(false);
        expect(containerSearchPanel("tab:1", alpha).controller.term.value).toBe("invoices");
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
