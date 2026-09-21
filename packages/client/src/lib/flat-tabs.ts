import { leaves } from "@/lib/layout-tree";
import type { Layout, LayoutNode, LayoutTab } from "@note/protocol";

/**
 * A layout read the way a phone reads it: one list of tabs and one tab in front (`state/mobile.ts`).
 *
 * Pure, and kept out of the store, because the order is the whole of the phone's contract with a
 * layout it never rearranges: the same tree must always read as the same list.
 */

/** One tab, with the pane it lives in. */
export interface FlatTab {
    paneId: string;
    tab: LayoutTab;
}

/**
 * Every tab as one list, in the order the layout holds them: pane by pane in `leaves` order — left to
 * right, top to bottom — and each pane's tabs in strip order.
 */
export function flattenTabs(layout: Layout): FlatTab[] {
    return leaves(layout).flatMap((pane) => pane.tabs.map((tab) => ({ paneId: pane.id, tab })));
}

/**
 * The pane whose active tab the phone shows: the focused pane while it has a tab, else the first pane
 * that has one — a focused pane can be empty, and an empty page with tabs behind it reads as lost work —
 * else the first pane.
 */
export function frontPaneOf(layout: Layout): LayoutNode | undefined {
    const panes = leaves(layout);
    return (
        panes.find((pane) => pane.id === layout.activeNodeId && pane.tabs.length > 0) ??
        panes.find((pane) => pane.tabs.length > 0) ??
        panes[0]
    );
}
