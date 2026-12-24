import { emptyLayout, type Layout, type LayoutNode, type LayoutTab } from "@note/protocol";

/**
 * The pane tree, as pure functions.
 *
 * Every export here takes a {@link Layout} and returns a new one; nothing is mutated, nothing is
 * reactive and nothing does I/O. That is what makes the interesting half of the layout engine —
 * preview tabs, splitting, pruning — testable in the `node` environment, and it is why the store in
 * `state/layout.ts` is nothing but "apply one of these, then save on a debounce".
 *
 * The document is flat (see `@note/protocol`'s `layout.ts`): a node names its parent, and the order
 * of the children of a split is their order in `nodes`. Two consequences run through this file:
 *
 * - Inserting a pane means inserting it *next to its sibling in the array*, never appending.
 * - Every operation ends in {@link normalize}, which is the only place that repairs the document.
 *   A caller therefore cannot leave behind an empty pane, a one-child split or a dangling
 *   `activeTabId`, whatever it does — and `validateLayout()` accepts whatever comes out.
 */

/**
 * Ids only have to be unique inside one view group, but a group is loaded from the server with ids a
 * previous session generated, so a bare counter would eventually collide with itself after a reload.
 * The per-session prefix costs six characters and removes the whole question.
 */
const session = Math.random().toString(36).slice(2, 8);
let counter = 0;

/** A fresh pane or split id, unique within this session and across reloads (see `session` above). */
export function nextNodeId(): string {
    counter += 1;
    return `pane-${session}-${counter}`;
}

/** A fresh tab id, from the same counter and session prefix as {@link nextNodeId}. */
export function nextTabId(): string {
    counter += 1;
    return `tab-${session}-${counter}`;
}

/** Where a split puts the new pane, named the way the user thinks about it rather than by axis. */
export type SplitDirection = "left" | "right" | "up" | "down";

/**
 * The smallest pane worth having, in pixels: a tab strip and a couple of lines under it.
 *
 * Not a property of the document — which stores shares of a parent and knows nothing about pixels —
 * but the one number the two places that turn a gesture into a size have to agree on. A divider will
 * not pull a pane below it, and a pane that cannot give *both* halves this much is not offered a split
 * zone at all. Without the second rule a window can be divided until the panes are shorter than their
 * own tab strips, and the only way back out is to drag every tab somewhere else.
 */
export const minPaneSize = 96;

export interface OpenTabOptions {
    /** Which pane to open in. The layout's active pane when absent. */
    paneId?: string;
    /** Opens as VS Code's italic tab: it replaces the pane's current preview tab rather than joining it. */
    preview?: boolean;
    /** Only for restoring a tab whose id has to survive — a fresh one is generated otherwise. */
    tabId?: string;
    /**
     * Where in the strip the tab goes. Set when the user chose the place — a container dropped
     * *between* two tabs — and left out otherwise, which appends and lets the rules below decide
     * whether it replaces a preview or a start tab instead.
     */
    index?: number;
    /**
     * The id of a tab this one takes the place of, whatever kind it is.
     *
     * For the case where the thing in the tab has *become* something else: answering a mail that was
     * sitting on its own in a folder turns it into a conversation, and the reader has to be
     * moved to the conversation because the message they were looking at is now one level inside it.
     * Opening it as a new tab leaves the old one behind showing the same mail under a second copy of
     * the same title, which reads as the shell having lost track of what is on screen.
     *
     * Stronger than the preview and start-tab rules below, which are about tabs somebody passed
     * *through*; this is a tab whose subject moved.
     */
    replace?: string;
}

// --- reading ----------------------------------------------------------------------------------------

/** The node with no parent — the whole layout's root, a pane or a split. `undefined` only for a broken layout. */
export function rootOf(layout: Layout): LayoutNode | undefined {
    return layout.nodes.find((node) => node.parentId === null);
}

/** The children of a split, in the order they are laid out. */
export function childrenOf(layout: Layout, id: string): LayoutNode[] {
    return layout.nodes.filter((node) => node.parentId === id);
}

/** Every pane, in visual (depth-first) order — which is also tab-cycling and focus order. */
export function leaves(layout: Layout): LayoutNode[] {
    const root = rootOf(layout);
    if (!root) {
        return layout.nodes.filter((node) => node.direction === null);
    }
    const found: LayoutNode[] = [];
    const stack: LayoutNode[] = [root];
    // Bounded by the node count: a malformed document is normalised, not trusted, but reading one
    // must not hang either.
    for (let steps = 0; stack.length > 0 && steps <= layout.nodes.length; steps += 1) {
        const node = stack.pop()!;
        if (node.direction === null) {
            found.push(node);
        } else {
            stack.push(...childrenOf(layout, node.id).reverse());
        }
    }
    return found;
}

/**
 * The leaf in the **top right corner** of a layout, or undefined for an empty one.
 *
 * The desktop app's window buttons float over that corner (ADR 0002), so that pane's tab strip is the
 * one that has to keep space clear for them. Walking the tree rather than measuring the DOM: a row
 * takes its last child, a column its first, and the answer is right before anything has been laid
 * out — which matters because the strip's padding is what stops the tabs being drawn under the
 * buttons in the first frame.
 */
export function topRightLeaf(layout: Layout): LayoutNode | undefined {
    return topLeaf(layout, "right");
}

/**
 * The leaf in the **top left corner**, which on macOS is the one beside the window's buttons when the
 * sidebar is closed. The mirror of {@link topRightLeaf}.
 */
export function topLeftLeaf(layout: Layout): LayoutNode | undefined {
    return topLeaf(layout, "left");
}

/** The uppermost leaf on one side: down the first child of every column and that side of every row. */
function topLeaf(layout: Layout, side: "left" | "right"): LayoutNode | undefined {
    let node = rootOf(layout);
    const seen = new Set<string>();
    while (node && node.direction !== null) {
        if (seen.has(node.id)) {
            return undefined;
        }
        seen.add(node.id);
        const children = childrenOf(layout, node.id);
        node = node.direction === "row" && side === "right" ? children[children.length - 1] : children[0];
    }
    return node;
}

/** The pane (leaf) with this id, or `undefined` when there is none or the id names a split. */
export function paneById(layout: Layout, paneId: string): LayoutNode | undefined {
    const node = layout.nodes.find((candidate) => candidate.id === paneId);
    return node?.direction === null ? node : undefined;
}

/** The tab with this id and the pane that holds it, searched across the whole layout. */
export function findTab(layout: Layout, tabId: string): { pane: LayoutNode; tab: LayoutTab } | undefined {
    for (const pane of layout.nodes) {
        const tab = pane.tabs.find((candidate) => candidate.id === tabId);
        if (tab) {
            return { pane, tab };
        }
    }
    return undefined;
}

/**
 * The pane a container is open in, preferring one where it is the *visible* tab: "reveal what is
 * already open" should not activate a background tab in some other pane when one is on screen.
 */
export function paneShowing(layout: Layout, containerId: string): LayoutNode | undefined {
    let fallback: LayoutNode | undefined;
    for (const pane of leaves(layout)) {
        const tab = pane.tabs.find((candidate) => candidate.containerId === containerId);
        if (!tab) {
            continue;
        }
        if (pane.activeTabId === tab.id) {
            return pane;
        }
        fallback ??= pane;
    }
    return fallback;
}

/** The pane that "open here" means: the active one, or the first if the document does not say. */
export function activePane(layout: Layout): LayoutNode | undefined {
    const named = layout.activeNodeId ? paneById(layout, layout.activeNodeId) : undefined;
    return named ?? leaves(layout)[0];
}

/** How many tabs the layout holds across all its panes; zero is an empty workspace. */
export function tabCount(layout: Layout): number {
    return layout.nodes.reduce((total, node) => total + node.tabs.length, 0);
}

/**
 * Whether two layouts are the **same arrangement** — the same panes, the same size, holding the same
 * tabs in the same order.
 *
 * Where you are *inside* that arrangement is not part of it: which tab is in front of each pane, which
 * pane has focus, and whether a tab is still a preview all change as a person reads, and none of them
 * is a thing anybody means by "I have changed this workspace". A saved workspace that called itself
 * modified because somebody clicked a second tab would be asking to be saved all day, and a mark that
 * is always on says nothing (ADR 0008).
 *
 * Node ids are compared, not just the shape: they survive a round trip through storage, and two
 * arrangements that differ only by identity are not something the shell can produce.
 */
export function sameArrangement(left: Layout, right: Layout): boolean {
    return shape(left) === shape(right);
}

function shape(layout: Layout): string {
    const nodes = [...layout.nodes]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((node) => ({
            id: node.id,
            parentId: node.parentId,
            direction: node.direction,
            size: node.size,
            tabs: node.tabs.map((tab) => `${tab.containerId ?? ""}:${tab.kind}`)
        }));
    return JSON.stringify(nodes);
}

// --- mutation ---------------------------------------------------------------------------------------

/**
 * `layout` normalised, a draft of it, and the pane in that draft an open goes to: `paneId`'s when
 * given, the target pane otherwise — `undefined` when there is no such pane.
 */
function openingPane(
    layout: Layout,
    paneId: string | undefined
): { base: Layout; draft: Draft; pane: LayoutNode | undefined } {
    const base = normalize(layout);
    const draft = draftOf(base);
    const pane = paneId ? leafIn(draft, paneId) : targetPaneIn(draft);
    return { base, draft, pane };
}

/** Makes `tabId` the active tab of `pane` and `pane` the active pane, and finishes the draft. */
function activated(draft: Draft, pane: LayoutNode, tabId: string): OpenResult {
    pane.activeTabId = tabId;
    draft.activeNodeId = pane.id;
    return { layout: finish(draft), tabId, paneId: pane.id };
}

/**
 * Opens a container, and returns the tab it ended up in — which may be one that already existed.
 *
 * The preview rule is the whole point of the function: a preview open *replaces* the target pane's
 * preview tab, keeping its position, so single-clicking through a folder leaves one tab behind
 * instead of twenty.
 */
export function openTab(layout: Layout, containerId: string, options: OpenTabOptions = {}): OpenResult {
    // Normalised first so that there is certainly a pane to open into, whatever was handed in.
    const { base, draft, pane } = openingPane(layout, options.paneId);
    if (!pane) {
        return { layout: base, tabId: "", paneId: base.activeNodeId ?? "" };
    }

    const existing = pane.tabs.find((tab) => tab.containerId === containerId);
    if (existing) {
        // Already here: activate it. An explicitly permanent open also settles the italics, which is
        // how "single click, then edit" turns a preview tab into a kept one.
        if (options.preview === false) {
            existing.preview = false;
        }
        return activated(draft, pane, existing.id);
    }

    const tab: LayoutTab = {
        id: options.tabId ?? nextTabId(),
        containerId,
        kind: "start",
        preview: options.preview === true
    };
    // Two tabs can be taken over rather than joined. A preview tab is VS Code's rule; a **start tab**
    // is the browser's — the new-tab page is where you were going somewhere *from*, so whatever you
    // went to belongs in its place rather than beside it. Only the one on screen, though: a start tab
    // parked further along the strip is one somebody kept. The agent's empty tab looks identical in
    // the layout and must survive: it is a half-written question, not a page you passed through.
    const named = options.replace ? pane.tabs.findIndex((candidate) => candidate.id === options.replace) : -1;
    const previewIndex = tab.preview ? pane.tabs.findIndex((candidate) => candidate.preview) : -1;
    const startIndex = pane.tabs.findIndex(
        (candidate) => blankKindOf(candidate) === "start" && candidate.id === pane.activeTabId
    );
    const replacing = named >= 0 ? named : previewIndex >= 0 ? previewIndex : startIndex;
    if (options.index !== undefined) {
        // An asked-for place beats both rules: somebody dropped this tab between two others, and
        // swallowing a preview tab elsewhere in the strip is not what they pointed at.
        pane.tabs.splice(Math.max(0, Math.min(options.index, pane.tabs.length)), 0, tab);
    } else if (replacing >= 0) {
        pane.tabs.splice(replacing, 1, tab);
    } else {
        pane.tabs.push(tab);
    }
    return activated(draft, pane, tab.id);
}

/** What an empty tab is: the start page, or a conversation with no first message yet. */
export type BlankKind = LayoutTab["kind"];

/** The kind of an empty tab, or `undefined` for a tab that has a container to show. */
function blankKindOf(tab: LayoutTab): BlankKind | undefined {
    return tab.containerId === null ? tab.kind : undefined;
}

/**
 * Opens a tab with nothing behind it yet: the start page, or the agent.
 *
 * A pane that already has one of this kind shows that one instead of collecting a row of identical
 * "New tab" pills — an empty tab is a place rather than a document, and there is only one of each per
 * pane. The two kinds are separate places, so the agent never lands on top of a half-typed search.
 */
export function openBlankTab(
    layout: Layout,
    kind: BlankKind,
    options: { paneId?: string; tabId?: string } = {}
): OpenResult {
    const { base, draft, pane } = openingPane(layout, options.paneId);
    if (!pane) {
        return { layout: base, tabId: "", paneId: base.activeNodeId ?? "" };
    }

    const existing = pane.tabs.find((tab) => blankKindOf(tab) === kind);
    const tab = existing ?? { id: options.tabId ?? nextTabId(), containerId: null, kind, preview: false };
    if (!existing) {
        pane.tabs.push(tab);
    }
    return activated(draft, pane, tab.id);
}

/**
 * Points an existing tab at a different container, or at none.
 *
 * This is what the agent does to its own tab, in both directions: the first message of a draft gives
 * the tab the conversation it just created, and *new chat* takes it away again. A tab rather than a
 * new one because the conversation is the same place — the reader is looking at it — and because
 * anything else would leave a trail of dead drafts along the strip.
 *
 * A second tab in the same pane already showing that container is closed by the move: one pane never
 * shows one container twice, and this is the one mutation that could produce that.
 */
export function setTabContainer(layout: Layout, tabId: string, containerId: string | null): Layout {
    const draft = draftOf(layout);
    const found = findTabIn(draft, tabId);
    if (!found || found.tab.containerId === containerId) {
        return layout;
    }
    found.tab.containerId = containerId;
    found.tab.preview = false;
    if (containerId !== null) {
        found.pane.tabs = found.pane.tabs.filter((tab) => tab.id === tabId || tab.containerId !== containerId);
    }
    found.pane.activeTabId = tabId;
    draft.activeNodeId = found.pane.id;
    return finish(draft);
}

/**
 * The tab holding a plugin's own view, wherever it is in the group (ADR 0052).
 *
 * `kind` rather than "a tab showing a container of that type", and the agent is why: a fork opened
 * from a transcript and a chat clicked in the sidebar are chats in tabs, not *the agent's tab*, and
 * neither should be emptied by the next press of "new chat". The kind stays on the tab once the
 * container exists, which is what makes it the plugin's tab rather than a tab that happens to show
 * one of its containers.
 */
export function findTabOfKind(layout: Layout, kind: string): { pane: LayoutNode; tab: LayoutTab } | undefined {
    for (const pane of leaves(layout)) {
        const tab = pane.tabs.find((candidate) => candidate.kind === kind);
        if (tab) {
            return { pane, tab };
        }
    }
    return undefined;
}

export interface OpenResult {
    layout: Layout;
    /** The tab the container ended up in — an existing one when it was already open there. */
    tabId: string;
    /** The pane that tab is in, which is also the layout's focused pane afterwards. */
    paneId: string;
}

export interface SplitResult {
    layout: Layout;
    /** The pane that was created. */
    paneId: string;
}

/** Preview → permanent. Double-clicking a tab, editing in it, or dragging it anywhere. */
export function promoteTab(layout: Layout, tabId: string): Layout {
    const draft = draftOf(layout);
    const found = findTabIn(draft, tabId);
    if (!found || !found.tab.preview) {
        return layout;
    }
    found.tab.preview = false;
    return finish(draft);
}

/**
 * Puts `tabId` in front of `paneId` and focuses that pane. Unchanged (same object) when the pane does not
 * hold the tab.
 */
export function activateTab(layout: Layout, paneId: string, tabId: string): Layout {
    const draft = draftOf(layout);
    const pane = leafIn(draft, paneId);
    if (!pane || !pane.tabs.some((tab) => tab.id === tabId)) {
        return layout;
    }
    pane.activeTabId = tabId;
    draft.activeNodeId = pane.id;
    return finish(draft);
}

/**
 * Closes one tab. The pane then shows its right-hand neighbour, or its left-hand one at the end of
 * the strip — VS Code's rule, and the one that makes closing several tabs in a row feel stationary.
 */
export function closeTab(layout: Layout, paneId: string, tabId: string): Layout {
    const draft = draftOf(layout);
    const pane = leafIn(draft, paneId);
    if (!pane) {
        return layout;
    }
    const index = pane.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) {
        return layout;
    }
    pane.tabs.splice(index, 1);
    if (pane.activeTabId === tabId) {
        pane.activeTabId = (pane.tabs[index] ?? pane.tabs[index - 1])?.id ?? null;
    }
    return finish(draft);
}

/**
 * Closes several tabs of one pane at once — "close others", "close all", and anything else the strip's
 * menu grows later.
 *
 * Not a fold over {@link closeTab}, which would run the repair pass once per tab and, on the way to
 * closing five of six, walk the active tab through four intermediate neighbours before landing on the
 * one it was always going to land on. The rule it keeps is the same one: when the tab in front is
 * among those going, the pane falls to the nearest **survivor** to its right, or to its left at the
 * end of the strip.
 */
export function closeTabs(layout: Layout, paneId: string, tabIds: readonly string[]): Layout {
    const draft = draftOf(layout);
    const pane = leafIn(draft, paneId);
    if (!pane) {
        return layout;
    }
    const doomed = new Set(tabIds);
    const kept = pane.tabs.filter((tab) => !doomed.has(tab.id));
    if (kept.length === pane.tabs.length) {
        return layout;
    }
    if (pane.activeTabId !== null && doomed.has(pane.activeTabId)) {
        // Where the tab in front stood, counted in survivors: everything kept from its left stays to
        // its left, so the survivor now at that index is the first one to its right.
        const at = pane.tabs.findIndex((tab) => tab.id === pane.activeTabId);
        const left = pane.tabs.filter((tab, index) => index < at && !doomed.has(tab.id)).length;
        pane.activeTabId = (kept[left] ?? kept[left - 1])?.id ?? null;
    }
    pane.tabs = kept;
    return finish(draft);
}

/**
 * Moves a tab to `index` within `toPaneId`. Reordering inside one strip and dragging into another
 * pane are deliberately the same call: to the tree they are the same edit, and having two entry
 * points would mean two places to get the promotion and the pruning right.
 *
 * `index` counts the target pane's tabs **with the moved tab already taken out**, which is what a
 * drop indicator between two visible tabs means.
 */
export function moveTab(layout: Layout, tabId: string, toPaneId: string, index: number): Layout {
    const draft = draftOf(layout);
    const target = leafIn(draft, toPaneId);
    if (!target) {
        return layout;
    }
    const tab = detachTab(draft, tabId);
    if (!tab) {
        return layout;
    }
    // Dragging a tab is one of the gestures that says "I mean to keep this open".
    tab.preview = false;
    target.tabs.splice(Math.max(0, Math.min(index, target.tabs.length)), 0, tab);
    target.activeTabId = tab.id;
    draft.activeNodeId = target.id;
    return finish(draft);
}

/** A new, empty split node of `axis` under `parentId`, taking `size` there: the parent of two halves. */
function splitNode(parentId: string | null, axis: "row" | "column", size: number): LayoutNode {
    return {
        id: nextNodeId(),
        parentId,
        direction: axis,
        size,
        tabs: [],
        activeTabId: null
    };
}

/**
 * Splits `paneId` and puts `tab` in the new half. If the tab is already open somewhere it is moved,
 * not copied — dropping a tab on a pane edge is a move, and two tabs with one id is a document the
 * server would reject anyway.
 *
 * A split along the parent's own axis just inserts a sibling; only a split *across* it needs a new
 * intermediate node. That is what keeps a row of four panes a row of four panes rather than a
 * right-leaning chain of pairs.
 */
export function splitPane(layout: Layout, paneId: string, direction: SplitDirection, tab: LayoutTab): SplitResult {
    const base = normalize(layout);
    const draft = draftOf(base);
    const pane = leafIn(draft, paneId);
    if (!pane) {
        return { layout: base, paneId };
    }
    /*
     * A pane's only tab, dropped on that same pane's own edge, is a gesture with nothing in it: the
     * tab would move into a new pane, the old one would be left empty, and the split above the two of
     * them would collapse back to the survivor. The window ends up looking exactly as it did.
     *
     * It is not free, though, and that is why it is answered here rather than left to `prune`. The
     * surviving pane is a *different* pane — new id, new component — so a drop that changed nothing
     * tore down and rebuilt the editor inside it, losing the selection, the scroll position and the
     * undo history along with it.
     *
     * By id, not by container: `openInSplit` hands this function a brand-new tab for a container that
     * may well already be open here, and opening a second view of one document beside itself is a
     * thing people mean to do.
     */
    if (pane.tabs.length === 1 && pane.tabs[0].id === tab.id) {
        return { layout: base, paneId: pane.id };
    }
    detachTab(draft, tab.id);

    const axis = direction === "left" || direction === "right" ? "row" : "column";
    const before = direction === "left" || direction === "up";
    const created: LayoutNode = {
        id: nextNodeId(),
        parentId: pane.parentId,
        direction: null,
        size: 50,
        tabs: [{ ...tab, preview: false }],
        activeTabId: tab.id
    };

    const parent = pane.parentId ? draft.nodes.find((node) => node.id === pane.parentId) : undefined;
    const index = draft.nodes.indexOf(pane);
    if (parent && parent.direction === axis) {
        // The new pane takes half of the one it was dropped on, so the panes either side keep theirs.
        pane.size = pane.size / 2;
        created.size = pane.size;
        draft.nodes.splice(before ? index : index + 1, 0, created);
    } else {
        const split = splitNode(pane.parentId, axis, pane.size);
        pane.parentId = split.id;
        pane.size = 50;
        created.parentId = split.id;
        // The split takes the pane's slot among its own siblings; the two halves go inside it, in the
        // order the direction asked for.
        draft.nodes.splice(index, 0, split);
        draft.nodes.splice(before ? index + 1 : index + 2, 0, created);
    }

    draft.activeNodeId = created.id;
    return { layout: finish(draft), paneId: created.id };
}

/**
 * Puts `tab` in a pane of its own at the **edge of the whole layout** — a full-height column beside
 * everything that is open, rather than a division of one pane.
 *
 * This is what the agent's button asks for. {@link splitPane} could not answer it: it halves
 * the pane it is given, so an agent summoned while the window is already a row of two would land
 * inside one of them, half as tall as the thing it is being asked about and stacked in a corner.
 *
 * `share` is the fraction of the layout the new column takes, and the rest keep their proportions
 * among themselves — a row of three panes stays a row of three panes, all a little narrower.
 */
export function splitRoot(
    layout: Layout,
    direction: SplitDirection,
    tab: LayoutTab,
    options: { share?: number; focus?: boolean } = {}
): SplitResult {
    const base = normalize(layout);
    const draft = draftOf(base);
    const root = draft.nodes.find((node) => node.parentId === null);
    if (!root) {
        return { layout: base, paneId: "" };
    }
    detachTab(draft, tab.id);

    const axis = direction === "left" || direction === "right" ? "row" : "column";
    const before = direction === "left" || direction === "up";
    const share = Math.min(0.9, Math.max(0.1, options.share ?? 0.5));
    const created: LayoutNode = {
        id: nextNodeId(),
        parentId: root.id,
        direction: null,
        size: 50,
        tabs: [{ ...tab, preview: false }],
        activeTabId: tab.id
    };

    if (root.direction === axis) {
        // Already divided this way: one more column at the end of the row. Sizes are relative
        // weights, so asking for a *fraction of the whole* means solving for the weight that
        // produces it once `repair()` has renormalised the row.
        const siblings = draft.nodes.filter((node) => node.parentId === root.id);
        const total = siblings.reduce((sum, node) => sum + node.size, 0);
        created.size = (total * share) / (1 - share);
        const first = siblings[0];
        draft.nodes.splice(before && first ? draft.nodes.indexOf(first) : draft.nodes.length, 0, created);
    } else {
        // A single pane, or divided the other way: everything that is there becomes one side of a new
        // root, and the column goes beside all of it.
        const split = splitNode(null, axis, root.size);
        const index = draft.nodes.indexOf(root);
        root.parentId = split.id;
        root.size = (1 - share) * 100;
        created.parentId = split.id;
        created.size = share * 100;
        draft.nodes.splice(index, 0, split);
        draft.nodes.splice(before ? index + 1 : draft.nodes.length, 0, created);
    }

    // Focus is "where the next tab opens", and a column opened *beside* your work must not become
    // that: clicking a document in the sidebar afterwards should still fill the pane you were
    // reading in, not replace the conversation you just opened.
    if (options.focus === true) {
        draft.activeNodeId = created.id;
    }
    return { layout: finish(draft), paneId: created.id };
}

/**
 * How many full-height columns the layout is divided into — what a new one would have to share the
 * window with, and therefore whether there is room for it at all.
 */
export function rootColumns(layout: Layout): number {
    const root = rootOf(layout);
    return root && root.direction === "row" ? childrenOf(layout, root.id).length : 1;
}

/** Writes the sizes a splitter drag produced. Anything that does not line up is ignored, not guessed. */
export function setSizes(layout: Layout, parentId: string, sizes: readonly number[]): Layout {
    const draft = draftOf(layout);
    const children = draft.nodes.filter((node) => node.parentId === parentId);
    if (children.length !== sizes.length) {
        return layout;
    }
    let changed = false;
    children.forEach((child, index) => {
        const size = sanitizeSize(sizes[index]);
        changed ||= size !== child.size;
        child.size = size;
    });
    return changed ? finish(draft) : layout;
}

/** Moves the focus — which pane a keyboard shortcut or an "open here" without a pane id means. */
export function focusPane(layout: Layout, paneId: string): Layout {
    if (layout.activeNodeId === paneId || !paneById(layout, paneId)) {
        return layout;
    }
    return finish({ nodes: draftOf(layout).nodes, activeNodeId: paneId });
}

// --- normalisation ----------------------------------------------------------------------------------

/**
 * The repair pass, and the last thing every mutation above does.
 *
 * It drops what a tree cannot have (orphans, cycles, a second root), removes panes that no longer
 * hold anything, collapses splits down to their last child, renormalises sibling sizes and points
 * `activeTabId` and `activeNodeId` at things that exist. Its contract is that whatever it returns is
 * accepted by `validateLayout()`, so the store can save it without a second thought.
 */
export function normalize(layout: Layout): Layout {
    return finish(draftOf(layout));
}

interface Draft {
    nodes: LayoutNode[];
    activeNodeId: string | null;
}

function draftOf(layout: Layout): Draft {
    return {
        nodes: layout.nodes.map((node) => ({ ...node, tabs: node.tabs.map((tab) => ({ ...tab })) })),
        activeNodeId: layout.activeNodeId
    };
}

function finish(draft: Draft): Layout {
    let nodes = dedupe(draft.nodes);
    nodes = reachable(nodes);
    nodes = prune(nodes);
    if (nodes.length === 0) {
        // Everything was empty. A view group always has one pane to open into, even when it is bare.
        return emptyLayout(nextNodeId());
    }
    repair(nodes);

    const layout: Layout = { nodes, activeNodeId: draft.activeNodeId };
    // A split is never the focused node: focus is "where the next tab opens", and only a pane can
    // answer that. Anything else falls back to the first pane in visual order.
    const panes = leaves(layout);
    const focused = panes.find((pane) => pane.id === layout.activeNodeId);
    layout.activeNodeId = (focused ?? panes[0])?.id ?? null;
    return layout;
}

/** Duplicate node and tab ids are both things `validateLayout()` refuses; the first one wins. */
function dedupe(nodes: LayoutNode[]): LayoutNode[] {
    const nodeIds = new Set<string>();
    const tabIds = new Set<string>();
    const kept: LayoutNode[] = [];
    for (const node of nodes) {
        if (nodeIds.has(node.id)) {
            continue;
        }
        nodeIds.add(node.id);
        node.tabs = node.tabs.filter((tab) => {
            if (tabIds.has(tab.id)) {
                return false;
            }
            tabIds.add(tab.id);
            return true;
        });
        kept.push(node);
    }
    return kept;
}

/**
 * Keeps only what hangs off the root. Orphans, second roots and cycles all fail the same test —
 * their ancestry does not end at the root — so one walk deals with all three.
 */
function reachable(nodes: LayoutNode[]): LayoutNode[] {
    if (nodes.length === 0) {
        return nodes;
    }
    const root = nodes.find((node) => node.parentId === null) ?? nodes[0];
    root.parentId = null;

    const alive = new Set<string>([root.id]);
    // One pass per level at worst, and the list is at most 64 nodes long.
    for (let round = 0; round < nodes.length; round += 1) {
        let grew = false;
        for (const node of nodes) {
            if (!alive.has(node.id) && node.parentId !== null && alive.has(node.parentId)) {
                alive.add(node.id);
                grew = true;
            }
        }
        if (!grew) {
            break;
        }
    }
    return nodes.filter((node) => alive.has(node.id));
}

/**
 * Removes empty panes and splits that no longer earn their place. One change per pass, repeated
 * until nothing moves: a collapse can expose the next one, and the list is short enough that being
 * obviously correct beats being clever.
 */
function prune(nodes: LayoutNode[]): LayoutNode[] {
    let current = nodes;
    for (let round = 0; round < nodes.length * 2 + 2; round += 1) {
        let changed = false;
        for (const split of current) {
            if (split.direction === null) {
                continue;
            }
            const children = current.filter((node) => node.parentId === split.id);
            const empty = children.find((child) => child.direction === null && child.tabs.length === 0);
            if (empty) {
                current = current.filter((node) => node !== empty);
                changed = true;
                break;
            }
            if (children.length === 0) {
                current = current.filter((node) => node !== split);
                changed = true;
                break;
            }
            if (children.length === 1) {
                const only = children[0];
                only.parentId = split.parentId;
                only.size = split.size;
                // The survivor has to take the split's *place* in the list, or it would end up in the
                // wrong position among what used to be the split's siblings.
                const index = current.indexOf(split);
                current = current.filter((node) => node !== split && node !== only);
                current.splice(index > current.length ? current.length : index, 0, only);
                changed = true;
                break;
            }
        }
        if (!changed) {
            break;
        }
    }
    return current;
}

function repair(nodes: LayoutNode[]): void {
    for (const node of nodes) {
        node.size = sanitizeSize(node.size);
        if (node.direction !== null) {
            // A split holding tabs is the one structural error that cannot be fixed by pointing at
            // something else, and it only happens if a caller wrote to the wrong node.
            node.tabs = [];
            node.activeTabId = null;
            continue;
        }
        if (node.activeTabId === null || !node.tabs.some((tab) => tab.id === node.activeTabId)) {
            node.activeTabId = node.tabs[0]?.id ?? null;
        }
    }

    // Sizes are relative weights, so rescaling a sibling group to 100 changes nothing on screen and
    // keeps the numbers readable after a pane has been removed from the middle of a row.
    for (const split of nodes) {
        if (split.direction === null) {
            continue;
        }
        const children = nodes.filter((node) => node.parentId === split.id);
        const total = children.reduce((sum, child) => sum + child.size, 0);
        // A group that already adds up is left exactly as it is, and that is what makes this
        // function settle. Rescaling rounds to a thousandth, so a row of six lands on 100.001 and
        // rescaling *that* takes a thousandth off the largest one — for ever, a little more each
        // time anything at all is done to the layout. Which is not a rendering problem (the sizes
        // are weights and are shared out again on the way to the screen) but a **saving** one: a
        // saved workspace is marked as changed by comparing arrangements (ADR 0008), and sizes that
        // never stop moving mean a mark that never goes out.
        if (total <= 0 || Math.abs(total - 100) < 0.01) {
            continue;
        }
        for (const child of children) {
            child.size = sanitizeSize(Math.round((child.size / total) * 100_000) / 1000);
        }
    }
}

function sanitizeSize(size: number): number {
    if (!Number.isFinite(size) || size <= 0) {
        return 1;
    }
    return Math.min(1000, Math.max(0.001, size));
}

// --- draft helpers ----------------------------------------------------------------------------------

function leafIn(draft: Draft, paneId: string): LayoutNode | undefined {
    const node = draft.nodes.find((candidate) => candidate.id === paneId);
    return node?.direction === null ? node : undefined;
}

function activePaneIn(draft: Draft): LayoutNode | undefined {
    const named = draft.activeNodeId ? leafIn(draft, draft.activeNodeId) : undefined;
    return named ?? draft.nodes.find((node) => node.direction === null);
}

/**
 * True while this pane is showing a **plugin's own tab** — the agent's, not a chat that merely sits
 * in one.
 *
 * Any kind other than `start` is such a tab (ADR 0052). Today the agent is the only one, and the rule
 * generalises the way the agent's does: a plugin that asked for a column of its own asked for it to
 * hold that plugin's thing.
 */
function showsPluginView(pane: LayoutNode): boolean {
    return pane.tabs.some((tab) => tab.id === pane.activeTabId && tab.kind !== "start");
}

/**
 * Where an open that named no pane lands: the focused one, **except the agent's**.
 *
 * The agent's column is a place for the agent. Typing in its composer focuses its pane, as typing in
 * any pane does — and without this, the next document opened from the sidebar, the palette or a link
 * would replace the conversation you opened it to ask about. Explicit opens are unaffected: a drop, a
 * pane's own "+" and a split all name their pane and mean it.
 *
 * If the agent's is the only pane there is, it is the answer after all — one pane is where everything
 * goes, which is exactly what the narrow-window fallback in `state/agent.ts` produces.
 */
function targetPaneIn(draft: Draft): LayoutNode | undefined {
    const pane = activePaneIn(draft);
    if (!pane || !showsPluginView(pane)) {
        return pane;
    }
    return draft.nodes.find((node) => node.direction === null && !showsPluginView(node)) ?? pane;
}

function findTabIn(draft: Draft, tabId: string): { pane: LayoutNode; tab: LayoutTab } | undefined {
    for (const pane of draft.nodes) {
        const tab = pane.tabs.find((candidate) => candidate.id === tabId);
        if (tab) {
            return { pane, tab };
        }
    }
    return undefined;
}

/** Takes a tab out of whichever pane holds it, leaving that pane showing a sensible neighbour. */
function detachTab(draft: Draft, tabId: string): LayoutTab | undefined {
    for (const pane of draft.nodes) {
        const index = pane.tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0) {
            continue;
        }
        const [tab] = pane.tabs.splice(index, 1);
        if (pane.activeTabId === tabId) {
            pane.activeTabId = (pane.tabs[index] ?? pane.tabs[index - 1])?.id ?? null;
        }
        return tab;
    }
    return undefined;
}
