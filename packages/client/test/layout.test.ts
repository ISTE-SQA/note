import {
    activateTab,
    childrenOf,
    closeTab,
    closeTabs,
    findTab,
    leaves,
    moveTab,
    normalize,
    findTabOfKind,
    openBlankTab,
    setTabContainer,
    openTab,
    paneShowing,
    promoteTab,
    rootColumns,
    focusPane,
    rootOf,
    sameArrangement,
    setSizes,
    splitPane,
    topLeftLeaf,
    topRightLeaf,
    splitRoot,
    tabCount,
    type SplitDirection
} from "@/lib/layout-tree";
import { emptyLayout, validateLayout, type Layout, type LayoutTab } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The pane tree. Everything interesting about the layout engine is in these pure
 * functions, so this is where it is tested — the components on top of them do nothing but render
 * what comes out and hand gestures back in.
 *
 * Two things are checked over and over on purpose. The **shape** after each operation, because a
 * layout that renders one pane too many is a bug the user sees immediately; and the fact that the
 * result is a tree `validateLayout()` accepts, because that is the contract the store relies on when
 * it PATCHes without looking.
 */

/** Container ids are real-shaped, though nothing here parses them. */
function container(n: number): string {
    return `01912f00-0000-7000-8000-0000000000${n.toString(16).padStart(2, "0")}`;
}

/** Every assertion about a layout goes through here: a valid document is half of every expectation. */
function valid(layout: Layout): Layout {
    expect(validateLayout(layout)).toBeUndefined();
    return layout;
}

function open(layout: Layout, n: number, options: { paneId?: string; preview?: boolean } = {}) {
    const result = openTab(layout, container(n), options);
    return { layout: valid(result.layout), tabId: result.tabId, paneId: result.paneId };
}

function startTab(layout: Layout, options: { paneId?: string } = {}) {
    return openBlankTab(layout, "start", options);
}

function chatTab(layout: Layout, options: { paneId?: string } = {}) {
    return openBlankTab(layout, "chat", options);
}

/** A single pane holding `count` tabs, and the ids they were given. */
function withTabs(count: number): { layout: Layout; tabIds: string[] } {
    let layout = emptyLayout("pane-root");
    const tabIds: string[] = [];
    for (let n = 0; n < count; n += 1) {
        const result = open(layout, n);
        layout = result.layout;
        tabIds.push(result.tabId);
    }
    return { layout, tabIds };
}

function tabFor(layout: Layout, tabId: string): LayoutTab {
    const found = findTab(layout, tabId);
    expect(found).toBeDefined();
    return found!.tab;
}

/** The containers a pane's tabs name, in strip order. `null` is a start tab, which names none. */
function containersIn(layout: Layout, paneId: string): (string | null)[] {
    return leaves(layout)
        .find((pane) => pane.id === paneId)!
        .tabs.map((tab) => tab.containerId);
}

describe("openTab", () => {
    it("opens into the focused pane and shows what it opened", () => {
        const { layout, tabId } = open(emptyLayout("pane-root"), 1);

        expect(leaves(layout)).toHaveLength(1);
        expect(layout.nodes[0].tabs).toHaveLength(1);
        expect(layout.nodes[0].activeTabId).toBe(tabId);
        expect(layout.activeNodeId).toBe("pane-root");
    });

    it("activates the tab a container already has rather than opening a second one", () => {
        const first = open(emptyLayout("pane-root"), 1);
        const second = open(first.layout, 2);
        const again = open(second.layout, 1);

        expect(again.tabId).toBe(first.tabId);
        expect(tabCount(again.layout)).toBe(2);
        expect(again.layout.nodes[0].activeTabId).toBe(first.tabId);
    });

    it("replaces the pane's preview tab in place, which is what makes it a preview tab", () => {
        let layout = open(emptyLayout("pane-root"), 1).layout;
        const previewed = open(layout, 2, { preview: true });
        layout = previewed.layout;
        const replacing = open(layout, 3, { preview: true });
        layout = replacing.layout;

        // Three containers were opened and two tabs exist: the second preview took the first's slot,
        // rather than accumulating beside it.
        expect(containersIn(layout, "pane-root")).toEqual([container(1), container(3)]);
        expect(findTab(layout, previewed.tabId)).toBeUndefined();
        expect(tabFor(layout, replacing.tabId).preview).toBe(true);
        expect(layout.nodes[0].activeTabId).toBe(replacing.tabId);
    });

    it("leaves a preview tab alone when the next open is a permanent one", () => {
        const previewed = open(emptyLayout("pane-root"), 1, { preview: true });
        const kept = open(previewed.layout, 2);

        expect(containersIn(kept.layout, "pane-root")).toEqual([container(1), container(2)]);
        expect(tabFor(kept.layout, previewed.tabId).preview).toBe(true);
    });

    it("settles the italics when the same container is opened permanently", () => {
        const previewed = open(emptyLayout("pane-root"), 1, { preview: true });
        const again = open(previewed.layout, 1, { preview: false });

        expect(again.tabId).toBe(previewed.tabId);
        expect(tabFor(again.layout, previewed.tabId).preview).toBe(false);
    });

    it("opens into the pane it was told to, wherever the focus is", () => {
        const { layout, tabIds } = withTabs(2);
        // Splitting focuses the new pane, so an open without a pane id would land there.
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const other = open(valid(split.layout), 9, { paneId: "pane-root" });

        expect(containersIn(other.layout, "pane-root")).toEqual([container(0), container(9)]);
        expect(other.paneId).toBe("pane-root");
        expect(other.layout.activeNodeId).toBe("pane-root");
    });
});

describe("openBlankTab", () => {
    it("opens a tab with no container behind it", () => {
        const { layout, tabId } = startTab(emptyLayout("pane-root"));
        valid(layout);

        expect(containersIn(layout, "pane-root")).toEqual([null]);
        expect(layout.nodes[0].activeTabId).toBe(tabId);
    });

    it("shows the pane's existing start page rather than collecting new ones", () => {
        const document = open(emptyLayout("pane-root"), 1);
        const first = startTab(document.layout);
        // Away to the document and back: a pane has one start page, and pressing the button again is
        // a request to see it rather than to have another.
        const away = activateTab(first.layout, "pane-root", document.tabId);
        const again = startTab(away);

        expect(again.tabId).toBe(first.tabId);
        expect(tabCount(again.layout)).toBe(2);
        expect(again.layout.nodes[0].activeTabId).toBe(first.tabId);
    });

    it("gives its place to whatever is opened from it, as a browser's new tab does", () => {
        const start = startTab(emptyLayout("pane-root"));
        const opened = open(start.layout, 1);
        valid(opened.layout);

        expect(containersIn(opened.layout, "pane-root")).toEqual([container(1)]);
        expect(findTab(opened.layout, start.tabId)).toBeUndefined();
    });

    it("leaves a start tab the pane is not showing alone", () => {
        const first = open(emptyLayout("pane-root"), 1);
        const start = startTab(first.layout);
        // Back to the document: the start page is now one the user parked, not the one they are
        // opening from, so the next container joins the strip instead of taking its place.
        const back = activateTab(start.layout, "pane-root", first.tabId);
        const second = open(back, 2);

        expect(containersIn(second.layout, "pane-root")).toEqual([container(1), null, container(2)]);
        expect(findTab(second.layout, start.tabId)).toBeDefined();
    });

    it("keeps the start page and the agent apart, one of each per pane", () => {
        const start = startTab(emptyLayout("pane-root"));
        const chat = chatTab(start.layout);
        valid(chat.layout);

        expect(chat.tabId).not.toBe(start.tabId);
        expect(tabCount(chat.layout)).toBe(2);
        // And asking again for either shows the one that is there.
        expect(chatTab(chat.layout).tabId).toBe(chat.tabId);
        expect(startTab(chat.layout).tabId).toBe(start.tabId);
    });

    /**
     * The rule that gives a start tab's place away is the browser's, and it is about the *start page*.
     * The agent's empty tab looks identical in the layout — no container, in front — and is not a
     * page you passed through on the way somewhere: it is a half-written question.
     */
    it("does not give the agent's empty tab away to whatever is opened next", () => {
        const chat = chatTab(emptyLayout("pane-root"));
        const opened = open(chat.layout, 1);

        expect(containersIn(opened.layout, "pane-root")).toEqual([null, container(1)]);
        expect(findTab(opened.layout, chat.tabId)).toBeDefined();
    });
});

describe("setTabContainer", () => {
    it("gives a draft the conversation its first message created, in place", () => {
        const chat = chatTab(emptyLayout("pane-root"));
        const started = valid(setTabContainer(chat.layout, chat.tabId, container(7)));

        expect(containersIn(started, "pane-root")).toEqual([container(7)]);
        // Still the agent's tab: that is what "new chat" looks for, and what the button comes back to.
        expect(tabFor(started, chat.tabId).kind).toBe("chat");
        expect(findTabOfKind(started, "chat")?.tab.id).toBe(chat.tabId);
    });

    it("empties the tab again for a new chat, keeping it where it was", () => {
        const first = open(emptyLayout("pane-root"), 1);
        const chat = chatTab(first.layout);
        const started = setTabContainer(chat.layout, chat.tabId, container(7));
        const emptied = valid(setTabContainer(started, chat.tabId, null));

        expect(containersIn(emptied, "pane-root")).toEqual([container(1), null]);
        expect(tabFor(emptied, chat.tabId).kind).toBe("chat");
    });

    it("does not leave one pane showing the same container twice", () => {
        const already = open(emptyLayout("pane-root"), 7);
        const chat = chatTab(already.layout);
        const moved = valid(setTabContainer(chat.layout, chat.tabId, container(7)));

        // The tab that was already showing it went; the agent's tab is the one left holding it.
        expect(containersIn(moved, "pane-root")).toEqual([container(7)]);
        expect(findTab(moved, already.tabId)).toBeUndefined();
        expect(findTabOfKind(moved, "chat")?.tab.id).toBe(chat.tabId);
    });

    /** A fork, or a chat clicked in the sidebar: a chat in a tab is not *the agent's* tab. */
    it("does not make an ordinary tab the agent's just because it shows a chat", () => {
        const opened = open(emptyLayout("pane-root"), 7);
        expect(findTabOfKind(opened.layout, "chat")).toBeUndefined();
    });
});

describe("promoteTab", () => {
    it("turns a preview tab into a permanent one and leaves everything else alone", () => {
        const previewed = open(emptyLayout("pane-root"), 1, { preview: true });
        const promoted = valid(promoteTab(previewed.layout, previewed.tabId));

        expect(tabFor(promoted, previewed.tabId).preview).toBe(false);
        // A later preview open now has nothing to replace, so it opens beside it.
        const next = open(promoted, 2, { preview: true });
        expect(containersIn(next.layout, "pane-root")).toEqual([container(1), container(2)]);
    });

    it("is a no-op for a tab that is already permanent", () => {
        const { layout, tabIds } = withTabs(1);
        expect(promoteTab(layout, tabIds[0])).toBe(layout);
    });
});

describe("activateTab and focus", () => {
    it("shows the named tab and focuses its pane", () => {
        const { layout, tabIds } = withTabs(3);
        const activated = valid(activateTab(layout, "pane-root", tabIds[0]));

        expect(activated.nodes[0].activeTabId).toBe(tabIds[0]);
        expect(activated.activeNodeId).toBe("pane-root");
    });

    it("finds the pane a container is showing", () => {
        const { layout, tabIds } = withTabs(2);
        const split = valid(splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1])).layout);

        expect(paneShowing(split, container(0))?.id).toBe("pane-root");
        expect(paneShowing(split, container(1))?.id).toBe(split.activeNodeId);
        expect(paneShowing(split, container(9))).toBeUndefined();
    });
});

describe("closeTab", () => {
    it("shows the tab on the right, and the one on the left at the end of the strip", () => {
        const { layout, tabIds } = withTabs(3);

        const middle = valid(closeTab(activateTab(layout, "pane-root", tabIds[1]), "pane-root", tabIds[1]));
        expect(middle.nodes[0].activeTabId).toBe(tabIds[2]);

        const last = valid(closeTab(layout, "pane-root", tabIds[2]));
        expect(last.nodes[0].activeTabId).toBe(tabIds[1]);
    });

    it("keeps the only pane when its last tab goes, rather than leaving nothing to open into", () => {
        const { layout, tabIds } = withTabs(1);
        const closed = valid(closeTab(layout, "pane-root", tabIds[0]));

        expect(leaves(closed)).toHaveLength(1);
        expect(tabCount(closed)).toBe(0);
        expect(closed.activeNodeId).toBe(leaves(closed)[0].id);
    });

    it("removes the emptied pane and collapses the split that held it", () => {
        const { layout, tabIds } = withTabs(2);
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const twoPanes = valid(split.layout);
        expect(leaves(twoPanes)).toHaveLength(2);
        expect(rootOf(twoPanes)!.direction).toBe("row");

        const closed = valid(closeTab(twoPanes, split.paneId, tabIds[1]));

        // The pane went, and with it the split: one child is not a split, it is just the child.
        expect(leaves(closed)).toHaveLength(1);
        expect(closed.nodes).toHaveLength(1);
        const survivor = rootOf(closed)!;
        expect(survivor.id).toBe("pane-root");
        expect(survivor.direction).toBeNull();
        expect(survivor.parentId).toBeNull();
        expect(survivor.tabs.map((tab) => tab.containerId)).toEqual([container(0)]);
    });

    it("leaves the panes either side alone when a middle pane empties", () => {
        const { layout, tabIds } = withTabs(3);
        const right = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const middle = splitPane(right.layout, right.paneId, "left", tabFor(right.layout, tabIds[2]));
        const three = valid(middle.layout);
        expect(leaves(three)).toHaveLength(3);

        const closed = valid(closeTab(three, middle.paneId, tabIds[2]));
        expect(leaves(closed).map((pane) => pane.id)).toEqual(["pane-root", right.paneId]);
        expect(rootOf(closed)!.direction).toBe("row");
    });
});

describe("closeTabs", () => {
    it("falls to the nearest survivor on the right when the tab in front is among them", () => {
        const { layout, tabIds } = withTabs(5);
        const on = activateTab(layout, "pane-root", tabIds[1]);

        // Everything around the second tab except the fourth, which is the only survivor to its right.
        const closed = valid(closeTabs(on, "pane-root", [tabIds[0], tabIds[1], tabIds[2]]));

        expect(closed.nodes[0].tabs.map((tab) => tab.id)).toEqual([tabIds[3], tabIds[4]]);
        expect(closed.nodes[0].activeTabId).toBe(tabIds[3]);
    });

    it("falls to the left when nothing survives to the right", () => {
        const { layout, tabIds } = withTabs(3);
        const on = activateTab(layout, "pane-root", tabIds[2]);

        const closed = valid(closeTabs(on, "pane-root", [tabIds[1], tabIds[2]]));

        expect(closed.nodes[0].activeTabId).toBe(tabIds[0]);
    });

    it("leaves the tab in front alone when it is not among them — 'close others'", () => {
        const { layout, tabIds } = withTabs(3);
        const on = activateTab(layout, "pane-root", tabIds[1]);

        const closed = valid(closeTabs(on, "pane-root", [tabIds[0], tabIds[2]]));

        expect(closed.nodes[0].tabs.map((tab) => tab.id)).toEqual([tabIds[1]]);
        expect(closed.nodes[0].activeTabId).toBe(tabIds[1]);
    });

    it("empties the pane on 'close all', and keeps it as somewhere to open into", () => {
        const { layout, tabIds } = withTabs(3);
        const closed = valid(closeTabs(layout, "pane-root", tabIds));

        expect(tabCount(closed)).toBe(0);
        expect(leaves(closed)).toHaveLength(1);
        expect(closed.activeNodeId).toBe(leaves(closed)[0].id);
    });

    it("takes the emptied pane and its split with it, leaving the other pane alone", () => {
        const { layout, tabIds } = withTabs(3);
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[2]));
        const two = valid(split.layout);
        const more = open(two, 9, { paneId: split.paneId });

        const closed = valid(closeTabs(more.layout, split.paneId, [tabIds[2], more.tabId]));

        expect(leaves(closed).map((pane) => pane.id)).toEqual(["pane-root"]);
        expect(closed.nodes[0].tabs.map((tab) => tab.containerId)).toEqual([container(0), container(1)]);
    });

    it("is the same layout when it is asked to close nothing it holds", () => {
        const { layout, tabIds } = withTabs(2);

        expect(closeTabs(layout, "pane-root", [])).toBe(layout);
        expect(closeTabs(layout, "pane-root", ["tab-nowhere"])).toBe(layout);
        expect(closeTabs(layout, "pane-missing", tabIds)).toBe(layout);
    });
});

describe("moveTab", () => {
    it("reorders within one strip", () => {
        const { layout, tabIds } = withTabs(3);
        const moved = valid(moveTab(layout, tabIds[2], "pane-root", 0));

        expect(containersIn(moved, "pane-root")).toEqual([container(2), container(0), container(1)]);
        expect(moved.nodes[0].activeTabId).toBe(tabIds[2]);
    });

    it("moves between panes, at the index asked for", () => {
        const { layout, tabIds } = withTabs(3);
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[2]));
        const two = valid(split.layout);

        const moved = valid(moveTab(two, tabIds[0], split.paneId, 0));

        expect(containersIn(moved, split.paneId)).toEqual([container(0), container(2)]);
        expect(containersIn(moved, "pane-root")).toEqual([container(1)]);
        expect(moved.activeNodeId).toBe(split.paneId);
    });

    it("promotes a preview tab, because dragging one means keeping it", () => {
        const first = open(emptyLayout("pane-root"), 1);
        const previewed = open(first.layout, 2, { preview: true });
        const moved = valid(moveTab(previewed.layout, previewed.tabId, "pane-root", 0));

        expect(tabFor(moved, previewed.tabId).preview).toBe(false);
    });

    it("prunes the pane it emptied", () => {
        const { layout, tabIds } = withTabs(2);
        const split = splitPane(layout, "pane-root", "down", tabFor(layout, tabIds[1]));
        const two = valid(split.layout);

        const moved = valid(moveTab(two, tabIds[1], "pane-root", 1));

        expect(leaves(moved)).toHaveLength(1);
        expect(containersIn(moved, "pane-root")).toEqual([container(0), container(1)]);
    });

    it("ignores a tab or a pane that is not there", () => {
        const { layout, tabIds } = withTabs(1);
        expect(moveTab(layout, tabIds[0], "pane-nowhere", 0)).toBe(layout);
        expect(moveTab(layout, "tab-nowhere", "pane-root", 0)).toBe(layout);
    });
});

describe("splitPane", () => {
    const cases: { direction: SplitDirection; axis: "row" | "column"; first: "created" | "origin" }[] = [
        { direction: "left", axis: "row", first: "created" },
        { direction: "right", axis: "row", first: "origin" },
        { direction: "up", axis: "column", first: "created" },
        { direction: "down", axis: "column", first: "origin" }
    ];

    for (const { direction, axis, first } of cases) {
        it(`puts the new pane ${direction} of the one it split`, () => {
            const { layout, tabIds } = withTabs(2);
            const split = splitPane(layout, "pane-root", direction, tabFor(layout, tabIds[1]));
            const result = valid(split.layout);

            const root = rootOf(result)!;
            expect(root.direction).toBe(axis);
            const order = childrenOf(result, root.id).map((child) => child.id);
            expect(order).toEqual(first === "created" ? [split.paneId, "pane-root"] : ["pane-root", split.paneId]);

            // The tab moved rather than being copied, and it is what the new pane shows.
            expect(containersIn(result, "pane-root")).toEqual([container(0)]);
            expect(containersIn(result, split.paneId)).toEqual([container(1)]);
            expect(result.activeNodeId).toBe(split.paneId);
        });
    }

    it("inserts a sibling instead of nesting when the parent already runs along that axis", () => {
        const { layout, tabIds } = withTabs(3);
        const one = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const two = splitPane(one.layout, one.paneId, "right", tabFor(one.layout, tabIds[2]));
        const result = valid(two.layout);

        const root = rootOf(result)!;
        expect(root.direction).toBe("row");
        // Three panes in one row, not a row containing a row.
        expect(childrenOf(result, root.id).map((child) => child.id)).toEqual(["pane-root", one.paneId, two.paneId]);
        expect(result.nodes).toHaveLength(4);
    });

    it("nests a new split when the direction crosses the parent's axis", () => {
        const { layout, tabIds } = withTabs(3);
        const right = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const below = splitPane(right.layout, right.paneId, "down", tabFor(right.layout, tabIds[2]));
        const result = valid(below.layout);

        const root = rootOf(result)!;
        expect(root.direction).toBe("row");
        const [left, column] = childrenOf(result, root.id);
        expect(left.id).toBe("pane-root");
        expect(column.direction).toBe("column");
        expect(childrenOf(result, column.id).map((child) => child.id)).toEqual([right.paneId, below.paneId]);
    });

    it("gives the two halves equal weights, and the panes beside them keep theirs", () => {
        const { layout, tabIds } = withTabs(3);
        const one = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const two = splitPane(one.layout, one.paneId, "right", tabFor(one.layout, tabIds[2]));
        const result = valid(two.layout);

        const sizes = childrenOf(result, rootOf(result)!.id).map((child) => child.size);
        // 50/50 became 50/25/25, renormalised to sum to 100.
        expect(sizes).toEqual([50, 25, 25]);
    });

    /**
     * What a sidebar row dropped on a pane's edge does (`openInSplit`): there is no tab yet, so the
     * split is handed a brand-new one. A container already open elsewhere must therefore end up on
     * screen *twice* — the two panes are two views of one document, which is a legitimate thing to
     * ask for and is exactly what dropping it beside itself means.
     */
    it("opens a second view of a container that is already open, given a new tab", () => {
        const { layout } = withTabs(1);
        const split = splitPane(layout, "pane-root", "right", {
            id: "tab-fresh",
            containerId: container(0),
            kind: "start",
            preview: false
        });
        const result = valid(split.layout);

        expect(containersIn(result, "pane-root")).toEqual([container(0)]);
        expect(containersIn(result, split.paneId)).toEqual([container(0)]);
        expect(tabCount(result)).toBe(2);
    });

    /**
     * The panes beside the one being split are the whole point of this test. Splitting used to
     * rescale them — not here, where the arithmetic has always been right, but on screen, because the
     * splitter component recomputed the whole group from the sizes its panels had at *mount*. The
     * document is now the only thing that decides a pane's size, so this is the assertion that says
     * what the screen must show.
     */
    it("takes the space out of the pane it split, and nothing out of the others", () => {
        const { layout, tabIds } = withTabs(4);
        const one = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        const two = splitPane(one.layout, one.paneId, "right", tabFor(one.layout, tabIds[2]));
        const row = valid(two.layout);
        const before = childrenOf(row, rootOf(row)!.id).map((child) => child.size);
        expect(before).toEqual([50, 25, 25]);

        // Split the pane in the middle. The one on either side of it keeps exactly what it had.
        const three = valid(splitPane(row, one.paneId, "down", tabFor(row, tabIds[3])).layout);
        const after = childrenOf(three, rootOf(three)!.id);
        expect(after.map((child) => child.size)).toEqual([50, 25, 25]);
        expect(after[0].id).toBe("pane-root");
        expect(after[2].id).toBe(two.paneId);
    });

    /**
     * The pane survives, rather than being replaced by an identical one: a pane is a component with an
     * editor inside it, and rebuilding it costs the scroll position, the selection and the undo
     * history of whatever was open.
     */
    it("does nothing when a pane's only tab is dropped on that pane's own edge", () => {
        const { layout, tabIds } = withTabs(1);
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[0]));

        expect(leaves(valid(split.layout))).toHaveLength(1);
        expect(split.paneId).toBe("pane-root");
        expect(leaves(split.layout)[0].id).toBe("pane-root");
        expect(containersIn(split.layout, "pane-root")).toEqual([container(0)]);
    });

    it("still splits when the pane has another tab to keep", () => {
        const { layout, tabIds } = withTabs(2);
        const split = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));

        expect(leaves(valid(split.layout))).toHaveLength(2);
        expect(split.paneId).not.toBe("pane-root");
    });

    it("does nothing when asked to split a pane that is not there", () => {
        const { layout, tabIds } = withTabs(1);
        const split = splitPane(layout, "pane-nowhere", "right", tabFor(layout, tabIds[0]));
        expect(leaves(split.layout)).toHaveLength(1);
        expect(tabCount(split.layout)).toBe(1);
    });
});

describe("splitRoot", () => {
    /** What the agent's button makes: a blank chat tab, in a column of its own. */
    function chat(): LayoutTab {
        return { id: "tab-agent", containerId: null, kind: "chat", preview: false };
    }

    /** A child's share of its parent, as a fraction — sizes are weights renormalised to 100. */
    function shareOf(layout: Layout, paneId: string): number {
        const pane = layout.nodes.find((node) => node.id === paneId)!;
        const siblings = childrenOf(layout, pane.parentId!);
        return pane.size / siblings.reduce((sum, node) => sum + node.size, 0);
    }

    it("wraps a single pane in a row and takes the share it asked for", () => {
        const { layout } = withTabs(2);
        const split = splitRoot(layout, "right", chat(), { share: 0.3 });
        const result = valid(split.layout);

        const root = rootOf(result)!;
        expect(root.direction).toBe("row");
        expect(childrenOf(result, root.id).map((child) => child.id)).toEqual(["pane-root", split.paneId]);
        expect(shareOf(result, split.paneId)).toBeCloseTo(0.3, 5);
        // Both tabs stayed where they were; the column is the only new thing.
        expect(containersIn(result, "pane-root")).toEqual([container(0), container(1)]);
    });

    it("appends a column to a row instead of dividing one of its panes", () => {
        const { layout, tabIds } = withTabs(3);
        const beside = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[2]));
        const split = splitRoot(beside.layout, "right", chat(), { share: 0.25 });
        const result = valid(split.layout);

        const root = rootOf(result)!;
        // Three columns in one row — the agent is beside *both*, not inside either.
        expect(childrenOf(result, root.id).map((child) => child.id)).toEqual([
            "pane-root",
            beside.paneId,
            split.paneId
        ]);
        expect(shareOf(result, split.paneId)).toBeCloseTo(0.25, 5);
        // And the two that were there keep their proportions relative to each other.
        expect(shareOf(result, "pane-root")).toBeCloseTo(shareOf(result, beside.paneId), 5);
    });

    it("spans the full height of a layout that is split top to bottom", () => {
        const { layout, tabIds } = withTabs(2);
        const below = splitPane(layout, "pane-root", "down", tabFor(layout, tabIds[1]));
        const split = splitRoot(below.layout, "right", chat(), { share: 0.4 });
        const result = valid(split.layout);

        const root = rootOf(result)!;
        expect(root.direction).toBe("row");
        // The stack of two becomes one side of the new root, so the column is as tall as both.
        const columns = childrenOf(result, root.id);
        expect(columns).toHaveLength(2);
        expect(columns[1].id).toBe(split.paneId);
        expect(columns[0].direction).toBe("column");
        expect(shareOf(result, split.paneId)).toBeCloseTo(0.4, 5);
    });

    it("takes the focus when asked, and leaves it alone otherwise", () => {
        const { layout } = withTabs(1);
        expect(valid(splitRoot(layout, "right", chat()).layout).activeNodeId).toBe("pane-root");

        const focused = splitRoot(layout, "right", chat(), { focus: true });
        expect(valid(focused.layout).activeNodeId).toBe(focused.paneId);
    });

    it("is not where the next document opens, even while it has the focus", () => {
        const { layout } = withTabs(1);
        const split = splitRoot(layout, "right", chat(), { focus: true });
        // Typing in the agent focuses its pane, as typing in any pane does. Opening a container from
        // the sidebar afterwards must still fill the pane being read, not replace the conversation.
        const opened = openTab(split.layout, container(7));

        expect(opened.paneId).toBe("pane-root");
        expect(containersIn(valid(opened.layout), "pane-root")).toEqual([container(0), container(7)]);
    });

    it("is where a document opens when it is the only pane there is", () => {
        // The narrow-window fallback: one pane, the agent among its tabs. Everything goes here.
        const { layout } = withTabs(1);
        const withAgent = chatTab(layout);
        const opened = openTab(withAgent.layout, container(7));

        expect(opened.paneId).toBe("pane-root");
        expect(leaves(valid(opened.layout))).toHaveLength(1);
    });

    it("counts the columns a new one would have to share the window with", () => {
        const { layout, tabIds } = withTabs(3);
        expect(rootColumns(layout)).toBe(1);

        const beside = splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1]));
        expect(rootColumns(beside.layout)).toBe(2);

        // A pane divided top to bottom is still one column: it takes one column's worth of width.
        const below = splitPane(beside.layout, "pane-root", "down", tabFor(beside.layout, tabIds[2]));
        expect(rootColumns(below.layout)).toBe(2);
    });

    it("collapses back to what was there when the column is closed", () => {
        const { layout } = withTabs(1);
        const split = splitRoot(layout, "right", chat(), { share: 0.3 });
        const closed = valid(closeTab(split.layout, split.paneId, "tab-agent"));

        // No leftover split, no empty pane: the layout is exactly what it was before.
        expect(leaves(closed)).toHaveLength(1);
        expect(rootOf(closed)!.id).toBe("pane-root");
    });
});

describe("setSizes", () => {
    it("writes what a splitter drag produced", () => {
        const { layout, tabIds } = withTabs(2);
        const split = valid(splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1])).layout);

        const resized = valid(setSizes(split, rootOf(split)!.id, [70, 30]));
        expect(childrenOf(resized, rootOf(resized)!.id).map((child) => child.size)).toEqual([70, 30]);
    });

    it("ignores a list that does not line up with the children, rather than guessing", () => {
        const { layout, tabIds } = withTabs(2);
        const split = valid(splitPane(layout, "pane-root", "right", tabFor(layout, tabIds[1])).layout);

        expect(setSizes(split, rootOf(split)!.id, [100])).toBe(split);
        expect(setSizes(split, "pane-nowhere", [50, 50])).toBe(split);
    });
});

describe("normalize", () => {
    it("accepts what it produces, given a document that is nothing like a tree", () => {
        const broken: Layout = {
            nodes: [
                { id: "a", parentId: null, direction: "row", size: 0, tabs: [], activeTabId: null },
                { id: "b", parentId: "a", direction: null, size: -3, tabs: [], activeTabId: "gone" },
                { id: "b", parentId: "a", direction: null, size: 1, tabs: [], activeTabId: null },
                { id: "orphan", parentId: "nobody", direction: null, size: 1, tabs: [], activeTabId: null },
                { id: "cycle-1", parentId: "cycle-2", direction: null, size: 1, tabs: [], activeTabId: null },
                { id: "cycle-2", parentId: "cycle-1", direction: null, size: 1, tabs: [], activeTabId: null },
                { id: "second-root", parentId: null, direction: null, size: 1, tabs: [], activeTabId: null }
            ],
            activeNodeId: "long-gone"
        };

        const repaired = valid(normalize(broken));

        expect(repaired.nodes).toHaveLength(1);
        expect(repaired.nodes[0].direction).toBeNull();
        expect(repaired.activeNodeId).toBe(repaired.nodes[0].id);
    });

    it("drops a duplicate tab id and repairs an activeTabId that points at nothing", () => {
        const shared: LayoutTab = { id: "tab-x", containerId: container(1), kind: "start", preview: false };
        const layout: Layout = {
            nodes: [
                { id: "root", parentId: null, direction: "row", size: 1, tabs: [], activeTabId: null },
                { id: "one", parentId: "root", direction: null, size: 1, tabs: [shared], activeTabId: "nope" },
                { id: "two", parentId: "root", direction: null, size: 1, tabs: [{ ...shared }], activeTabId: "tab-x" }
            ],
            activeNodeId: "root"
        };

        const repaired = valid(normalize(layout));

        // The second copy went, which emptied that pane, which collapsed the split.
        expect(repaired.nodes).toHaveLength(1);
        expect(repaired.nodes[0].id).toBe("one");
        expect(repaired.nodes[0].activeTabId).toBe("tab-x");
    });

    it("never leaves a split holding tabs", () => {
        const layout: Layout = {
            nodes: [
                {
                    id: "root",
                    parentId: null,
                    direction: "row",
                    size: 1,
                    tabs: [{ id: "tab-y", containerId: container(2), kind: "start", preview: false }],
                    activeTabId: "tab-y"
                },
                { id: "one", parentId: "root", direction: null, size: 1, tabs: [], activeTabId: null },
                {
                    id: "two",
                    parentId: "root",
                    direction: null,
                    size: 1,
                    tabs: [{ id: "tab-z", containerId: container(3), kind: "start", preview: false }],
                    activeTabId: "tab-z"
                }
            ],
            activeNodeId: "root"
        };

        const repaired = valid(normalize(layout));
        expect(tabCount(repaired)).toBe(1);
        expect(repaired.nodes[0].id).toBe("two");
    });

    it("is stable: normalising twice changes nothing the second time", () => {
        const { layout, tabIds } = withTabs(3);
        const split = splitPane(layout, "pane-root", "down", tabFor(layout, tabIds[2]));
        const once = valid(normalize(split.layout));
        expect(normalize(once)).toEqual(once);
    });

    /**
     * The same, for a group whose sizes do not divide evenly — which is the case that used to drift.
     * Sizes are rescaled to add up to a hundred and rounded to a thousandth, so six panes land on
     * 100.001 and the *next* pass took a thousandth off the largest one, and the one after that took
     * another. Nothing moved on screen, but the arrangement was never equal to itself twice, so a
     * saved workspace was permanently marked as having something to save (ADR 0008).
     */
    it("settles on sizes that do not divide evenly", () => {
        const nodes: Layout["nodes"] = [
            { id: "row", parentId: null, direction: "row", size: 1, tabs: [], activeTabId: null }
        ];
        for (let index = 0; index < 6; index += 1) {
            nodes.push({
                id: `pane-${index}`,
                parentId: "row",
                direction: null,
                size: 100 / 6,
                tabs: [{ id: `tab-${index}`, containerId: container(index), kind: "start", preview: false }],
                activeTabId: `tab-${index}`
            });
        }
        const once = valid(normalize({ nodes, activeNodeId: "pane-0" }));
        const twice = valid(normalize(once));
        expect(twice).toEqual(once);
        expect(normalize(twice)).toEqual(once);
    });
});

/**
 * What counts as having changed a workspace (ADR 0008). The mark on a saved workspace's tile is this
 * predicate, so everything it calls a change is something a person has to press "save" over.
 */
describe("sameArrangement", () => {
    const paneOf = (layout: Layout, paneId: string) => layout.nodes.find((node) => node.id === paneId)!;

    it("ignores which tab is in front", () => {
        const first = open(startTab(emptyLayout("pane-1")).layout, 1);
        const second = open(first.layout, 2);
        const switched = valid(activateTab(second.layout, second.paneId, first.tabId));
        expect(sameArrangement(second.layout, switched)).toBe(true);
    });

    it("ignores which pane has focus", () => {
        // Two tabs, because splitting moves one of them out: a pane emptied by the split is pruned.
        const first = open(emptyLayout("pane-1"), 1);
        const second = open(first.layout, 2);
        const split = splitPane(second.layout, second.paneId, "right", paneOf(second.layout, second.paneId).tabs[1]!);
        const moved = valid(focusPane(split.layout, split.paneId));
        expect(sameArrangement(split.layout, moved)).toBe(true);
    });

    it("ignores a preview tab becoming permanent", () => {
        const opened = open(emptyLayout("pane-1"), 1, { preview: true });
        const permanent = valid(promoteTab(opened.layout, opened.tabId));
        expect(sameArrangement(opened.layout, permanent)).toBe(true);
    });

    it("sees a tab arriving, and one leaving", () => {
        const one = open(emptyLayout("pane-1"), 1);
        const two = open(one.layout, 2);
        expect(sameArrangement(one.layout, two.layout)).toBe(false);
        const back = valid(closeTab(two.layout, two.paneId, two.tabId));
        expect(sameArrangement(one.layout, back)).toBe(true);
    });

    it("sees a pane being split, and resized", () => {
        const first = open(emptyLayout("pane-1"), 1);
        const second = open(first.layout, 2);
        const split = splitPane(second.layout, second.paneId, "right", paneOf(second.layout, second.paneId).tabs[1]!);
        expect(sameArrangement(second.layout, split.layout)).toBe(false);
        // The node the two panes hang off, which the split created.
        const parentId = split.layout.nodes.find((node) => node.id === split.paneId)!.parentId!;
        const resized = valid(setSizes(split.layout, parentId, [30, 70]));
        expect(sameArrangement(split.layout, resized)).toBe(false);
    });
});

/**
 * Which pane the desktop app's window buttons float over (ADR 0002). Not a measurement: the strip's
 * padding has to be right in the first frame, before anything has been laid out.
 */
describe("the top left pane", () => {
    it("is the left-hand one of a side-by-side split, and the upper one of a stacked split", () => {
        const { layout, tabIds } = withTabs(2);
        for (const side of ["right", "down"] as const) {
            const split = valid(splitPane(layout, leaves(layout)[0]!.id, side, tabFor(layout, tabIds[1]!)).layout);
            expect(topLeftLeaf(split)?.id).toBe(leaves(split)[0]!.id);
        }
    });
});

describe("the top right pane", () => {
    it("is the only pane when there is only one", () => {
        const { layout } = withTabs(1);
        expect(topRightLeaf(layout)?.id).toBe(leaves(layout)[0]!.id);
    });

    it("is the right-hand one of a side-by-side split", () => {
        const { layout, tabIds } = withTabs(2);
        const split = valid(splitPane(layout, leaves(layout)[0]!.id, "right", tabFor(layout, tabIds[1]!)).layout);
        const panes = leaves(split);

        expect(topRightLeaf(split)?.id).toBe(panes[panes.length - 1]!.id);
    });

    it("is the upper one of a stacked split", () => {
        const { layout, tabIds } = withTabs(2);
        const split = valid(splitPane(layout, leaves(layout)[0]!.id, "down", tabFor(layout, tabIds[1]!)).layout);

        // Splitting downwards makes the *original* pane the top one, and it is the one under the
        // buttons — the new pane below it is not, however far right it reaches.
        expect(topRightLeaf(split)?.id).toBe(leaves(split)[0]!.id);
    });

    it("answers nothing for a layout with no panes at all", () => {
        expect(topRightLeaf({ nodes: [], activeNodeId: null })).toBeUndefined();
    });
});
