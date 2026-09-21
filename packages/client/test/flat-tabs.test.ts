import { flattenTabs, frontPaneOf } from "@/lib/flat-tabs";
import { focusPane, leaves, openTab, splitPane } from "@/lib/layout-tree";
import { emptyLayout, type Layout } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The phone's reading of a layout (`MobileShell`): one list of tabs and one tab in front, from a tree
 * it never rearranges. The order is what the tab list, the tab count and the header's swipe all agree
 * on, so it is pinned here against a split the phone itself could never have made.
 */

function container(n: number): string {
    return `01912f00-0000-7000-8000-0000000000${n.toString(16).padStart(2, "0")}`;
}

function tab(id: string) {
    return { id, containerId: null, kind: "start" as const, preview: false };
}

/** Two tabs on the left, one split off to the right: what a desktop leaves behind. */
function splitLayout(): { layout: Layout; left: string; right: string } {
    let layout = emptyLayout();
    layout = openTab(layout, container(1)).layout;
    layout = openTab(layout, container(2)).layout;
    const left = leaves(layout)[0]!.id;
    const split = splitPane(layout, left, "right", tab("aside"));
    return { layout: split.layout, left, right: split.paneId };
}

describe("flattenTabs", () => {
    it("reads pane by pane, left to right, each pane's tabs in strip order", () => {
        const { layout, left, right } = splitLayout();

        const flat = flattenTabs(layout);

        expect(flat.map((entry) => entry.paneId)).toEqual([left, left, right]);
        expect(flat.map((entry) => entry.tab.containerId)).toEqual([container(1), container(2), null]);
    });

    it("is empty for a layout with nothing open", () => {
        expect(flattenTabs(emptyLayout())).toEqual([]);
    });
});

describe("frontPaneOf", () => {
    it("is the focused pane", () => {
        const { layout, left, right } = splitLayout();

        expect(frontPaneOf(focusPane(layout, right))?.id).toBe(right);
        expect(frontPaneOf(focusPane(layout, left))?.id).toBe(left);
    });

    it("passes over a focused pane with nothing in it, so the page is never empty while tabs exist", () => {
        const { layout, right } = splitLayout();
        const emptied = {
            ...layout,
            nodes: layout.nodes.map((node) => (node.id === right ? { ...node, tabs: [], activeTabId: null } : node))
        } as Layout;

        expect(frontPaneOf(focusPane(emptied, right))?.tabs.length).toBe(2);
    });
});
