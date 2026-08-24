import { createSearchController, type SearchController } from "@/state/search";
import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { ref, shallowReactive, type Ref } from "vue";

/**
 * The state behind the container search panel — `Ctrl+F` inside whatever is open (ADR 0059).
 *
 * There is one panel per **view**, not per container and not per pane. The same document open in two
 * panes has two of these, for the reason `state/view-state.ts` gives at length: they are two views,
 * they are being used to look at different things, and a shared query would have one pane's typing
 * rewrite the other's results.
 *
 * It is a registry of its own rather than entries in a {@link import("./view-state").ViewScope}
 * because a controller has a **disposer** — a watcher and an in-flight request — and a view scope
 * hands back plain refs it never has to clean up. Dropping one of these on the floor leaks a watcher
 * per tab that was ever searched in.
 *
 * Nothing here imports the layout. The layout calls {@link retainContainerSearches} when it prunes
 * view scopes, and the keybinding resolves which view is in front; keeping the dependency one-way is
 * what stops this and `state/layout.ts` from importing each other.
 */

/**
 * The panel's width, shared by every panel and remembered across sessions — the sidebar's arrangement
 * (`state/shell.ts`) and for the same reason. Somebody who widens it once has said how wide they want
 * a result list, not how wide they want *this* result list; a width per view would have to be
 * re-dragged in every tab.
 *
 * Whether a panel is **open** is per view, because that is a statement about one thing you are doing.
 */
export const searchPanelWidth: RemovableRef<number> = useLocalStorage("note.container-search-width", 340);

/** Narrower than this and a hit's title, path and snippet stop fitting on any line. */
export const searchPanelMinWidth = 260;

/** Past this it is not a panel beside the container any more; it is a second pane. */
export const searchPanelMaxWidth = 720;

/** Dragged narrower than this, the edge closes the panel instead of resizing it. */
export const searchPanelCollapseAt = 200;

export interface ContainerSearchPanel {
    readonly viewKey: string;
    /** The container this panel searches beneath, which is whatever its view is showing. */
    readonly containerId: string;
    readonly open: Ref<boolean>;
    readonly controller: SearchController;
    /** Which hit the keyboard is on; `-1` for none. Reset whenever the results are replaced. */
    readonly cursor: Ref<number>;
    /**
     * Bumped every time something asks for the box to take the caret.
     *
     * A counter rather than a boolean because the interesting case is `Ctrl+F` pressed while the panel
     * is *already* open, which changes no other state at all — the panel has to be told again, and a
     * flag that is already true says nothing.
     */
    readonly focusRequest: Ref<number>;
}

/**
 * Reactive in the map itself, so a pane re-renders when a view gains a panel it did not have.
 * Shallow: the entries hold refs of their own and a deep proxy would hand back a copy of each,
 * after which a disposer could no longer tell whether what it holds is what it registered.
 */
const panels = shallowReactive(new Map<string, ContainerSearchPanel>());

function create(viewKey: string, containerId: string): ContainerSearchPanel {
    const controller = createSearchController();
    // The whole of what makes this panel different from the palette: one filter, never cleared, that
    // the API answers with a recursive walk of the subtree (`SearchService.subtreeFilter`).
    controller.filters.containerId = containerId;
    return {
        viewKey,
        containerId,
        open: ref(false),
        controller,
        cursor: ref(-1),
        focusRequest: ref(0)
    };
}

/**
 * This view's panel, created on first ask.
 *
 * A view whose **container changed underneath it** gets a new one: `setTabContainer` moves a tab's
 * subject (the agent's draft becoming a conversation, ADR 0052), and a scoped search that went on
 * asking about the container that used to be there would answer a question nobody is asking.
 */
export function containerSearchPanel(viewKey: string, containerId: string): ContainerSearchPanel {
    const existing = panels.get(viewKey);
    if (existing && existing.containerId === containerId) {
        return existing;
    }
    existing?.controller.dispose();
    const panel = create(viewKey, containerId);
    panels.set(viewKey, panel);
    return panel;
}

/** The panel this view already has, or nothing. For anything that must not create one by asking. */
export function peekContainerSearchPanel(viewKey: string): ContainerSearchPanel | undefined {
    return panels.get(viewKey);
}

/** Opens it and asks for the caret. Idempotent except for the caret, which is the point. */
export function openContainerSearch(viewKey: string, containerId: string): ContainerSearchPanel {
    const panel = containerSearchPanel(viewKey, containerId);
    panel.open.value = true;
    panel.focusRequest.value += 1;
    return panel;
}

/**
 * What `Ctrl+F` does.
 *
 * Pressed with the panel closed it opens; pressed with the panel open it takes the caret back and
 * selects what is in the box, which is what every find bar does and what makes the chord usable as
 * "search for this other thing now". It does **not** toggle closed — `Escape` is how a find bar is
 * dismissed, and a chord that closed the thing you were about to type into would be a trap for anyone
 * who pressed it twice.
 */
export function toggleContainerSearch(viewKey: string, containerId: string): void {
    openContainerSearch(viewKey, containerId);
}

/** Closes it, keeping the term and the results for the next time it is opened. */
export function closeContainerSearch(viewKey: string): void {
    const panel = panels.get(viewKey);
    if (panel) {
        panel.open.value = false;
    }
}

/**
 * The edge was dragged. Narrower than {@link searchPanelCollapseAt} closes *this* panel rather than
 * resizing every one of them, which is the asymmetry the two pieces of state already describe:
 * the width is shared, being open is not.
 */
export function resizeContainerSearch(viewKey: string, width: number): void {
    if (width < searchPanelCollapseAt) {
        closeContainerSearch(viewKey);
        return;
    }
    const panel = panels.get(viewKey);
    if (panel) {
        panel.open.value = true;
    }
    searchPanelWidth.value = Math.round(Math.min(Math.max(width, searchPanelMinWidth), searchPanelMaxWidth));
}

/**
 * Drops the panels of views that are no longer open, disposing each controller.
 *
 * Called by the layout store beside `retainViews`, with the same set and the same keys — a panel is
 * keyed by the view key, so "still open" is the identical question. Kept as a separate call rather
 * than folded into `retainViews` because that module deliberately holds nothing that needs closing.
 */
export function retainContainerSearches(live: ReadonlySet<string>): void {
    for (const [key, panel] of [...panels]) {
        const root = key.split("/")[0] ?? "";
        if ((root.startsWith("tab:") || root.startsWith("pane:")) && !live.has(root)) {
            panel.controller.dispose();
            panels.delete(key);
        }
    }
}

/** For tests, and for anything that wants to assert this does not grow without bound. */
export function containerSearchPanelCount(): number {
    return panels.size;
}

/** For tests: forget every panel, disposing what it held. */
export function resetContainerSearches(): void {
    for (const panel of panels.values()) {
        panel.controller.dispose();
    }
    panels.clear();
}
