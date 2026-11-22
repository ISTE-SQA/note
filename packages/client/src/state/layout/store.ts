import * as tree from "@/lib/layout-tree";
import { retainContainerSearches } from "@/state/container-search";
import { retainViews, paneViewKey, tabViewKey } from "@/state/view-state";
import { retainViewSteps } from "@/state/tab-history";
import { compareSiblings } from "@note/container-model";
import type { Layout, ViewGroup } from "@note/protocol";
import { computed, reactive, ref, type ComputedRef } from "vue";

/**
 * The workspaces this window holds and what is read off them: which one is in front, its pane tree,
 * the focused pane and tab, and the per-view state released when a tab is no longer open anywhere.
 *
 * A module of its own because every other part of the layout store — loading, the workspace
 * lifecycle, folders, persistence and the tab operations in `state/layout.ts` — reads and writes these
 * same maps, and they may exist only once. `state/layout.ts` is the entry point and says what the
 * store is for.
 */

/** Every workspace this window holds, by id: the account's saved ones and this browser's own. */
export const groupsById = reactive(new Map<string, ViewGroup>());
const activeId = ref<string | undefined>(undefined);

/**
 * The saved workspaces whose arrangement in this browser is not the one on the server, keyed by id.
 *
 * Reactive because the rail marks them: a workspace with something to save says so, or "Save
 * workspace" is a menu item nobody can tell they need. Written to local storage alongside the
 * unpinned workspaces, and cleared the moment the arrangement is saved.
 */
export const drafts = reactive(new Map<string, Layout>());

/**
 * What each saved workspace looks like *as saved*, straight from the server and never overlaid.
 *
 * Kept because closing one throws the draft away and puts the saved arrangement back on screen, and
 * the only other copy of it is a request away — the layout in `groupsById` is the working one.
 *
 * There is no "unsaved" mark drawn from it any more: a workspace in use differs from its saved
 * arrangement nearly all the time, so a tile marked for that was marked permanently and said nothing.
 */
export const savedLayouts = new Map<string, Layout>();

/** A workspace with nothing open in it. It cannot be saved, and there is never more than one. */
export function isEmptyWorkspace(group: ViewGroup): boolean {
    return tree.tabCount(group.layout) === 0;
}

/** Every workspace this account has, open or not, in rail order. */
export const viewGroups: ComputedRef<ViewGroup[]> = computed(() => [...groupsById.values()].sort(compareSiblings));
/** The workspaces on the rail right now — the ones a window can switch between. */
export const openGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.open));
/** The workspaces kept by "Save workspace" (ADR 0008), whether or not they are open. */
export const savedGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.pinned));

/** The id of the workspace in front, or `undefined` for the rail's `+`. Written by the layout modules only. */
export const activeGroupId = activeId;
/** The workspace in front, or `undefined` while the rail's `+` (the start page) is selected. */
export const activeGroup: ComputedRef<ViewGroup | undefined> = computed(() =>
    activeId.value ? groupsById.get(activeId.value) : undefined
);
/** The pane tree of the workspace in front — what every tab and pane mutation below edits. */
export const activeLayout: ComputedRef<Layout | undefined> = computed(() => activeGroup.value?.layout);

/** The pane an "open here" without a pane id lands in, and the one the tab strip draws as focused. */
export const activePaneId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    return layout ? tree.activePane(layout)?.id : undefined;
});

/**
 * The tab the focused pane is showing, for anything that needs to name the *view* rather than what is
 * in it — the search panel is keyed by view (ADR 0059), so `Ctrl+F` has to resolve one.
 */
export const activeTabId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    // `activeTabId` on a pane is nullable — a pane with no tabs at all shows the start page — and
    // "no tab" is one answer here rather than two.
    return (layout ? tree.activePane(layout)?.activeTabId : undefined) ?? undefined;
});

/**
 * The container the focused pane is showing — the answer to "where am I?" for anything outside the
 * panes that wants to keep up with them, which so far is the sidebar following along (§6.2).
 *
 * `undefined` for a blank tab, the start page and the agent's own tab: those are places in the shell,
 * not places in the tree, and a follower should stay where it is rather than clear itself.
 */
export const activeContainerId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    const pane = layout ? tree.activePane(layout) : undefined;
    const tab = pane?.tabs.find((candidate) => candidate.id === pane.activeTabId);
    return tab?.containerId ?? undefined;
});

/** False until the first listing has resolved — the shell shows a skeleton rather than an empty state. */
export const layoutReady = ref(false);

/**
 * The tab currently being dragged. Ephemeral shell state rather than part of the document, shared
 * between the tab strip that started the drag and the pane body that may end it, exactly as
 * `components/sidebar/state.ts` does for rows.
 *
 * The ref exists *as well as* the drag's flavour because `dataTransfer.getData` returns nothing
 * during `dragover` — the flavour is all a drop target can see there, and the payload has to come
 * from here.
 */
export const draggingTabId = ref<string | undefined>(undefined);

/**
 * Releases the view state (`state/view-state.ts`) and the search panel
 * (`state/container-search.ts`) of every tab that is no longer open anywhere.
 *
 * Here rather than in `closeTab`, because closing a tab is not the only way to lose one: a group is
 * deleted, a container is removed underneath its tabs, a whole layout is replaced by one from the
 * server. Recomputing the live set after any mutation is a walk over a handful of arrays and is the
 * one version of this that cannot be forgotten at a new call site.
 */
export function forgetClosedTabs(): void {
    const live = new Set<string>();
    for (const group of groupsById.values()) {
        for (const node of group.layout.nodes) {
            live.add(paneViewKey(node.id));
            for (const tab of node.tabs) {
                live.add(tabViewKey(tab.id));
            }
        }
    }
    retainViews(live);
    retainViewSteps(live);
    // The same set and the same keys, and a separate call because this one has something to close:
    // a panel holds a search controller, which holds a watcher and possibly a request in flight.
    retainContainerSearches(live);
}
