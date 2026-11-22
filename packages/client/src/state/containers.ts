import {
    cache,
    childIds,
    containersById,
    expanded,
    isExpandable,
    nextChildCursor,
    selectedId
} from "@/state/containers/cache";
import { childrenInFlight, loadChildren, loadMoreChildren } from "@/state/containers/levels";
import type { Container } from "@note/protocol";

/**
 * The container tree, as a module-scope singleton in the same style as `state/auth.ts`: plain refs,
 * no store framework. There is exactly one tree per tab and every consumer — sidebar, breadcrumbs,
 * the pane layout — wants the same cache, so instances would only add ceremony.
 *
 * **Loaded on demand** (Note.md §6.2, ADR 0135). The roots and the top level are listed when the
 * sidebar mounts; every other level is listed when somebody opens it, and a container reached by id is
 * fetched when somebody asks for it. ADR 0135 replaced this with a copy of everything the account can
 * read, which on a real account was 22,000 rows — mostly chat messages and mails nobody had opened —
 * downloaded on every load to draw a sidebar of seven folders. It is undone here.
 *
 * The cache is flat (`containersById` plus a parent → ordered ids index) rather than a nested tree,
 * because a nested structure would make "patch the container the server just told me changed" a
 * search instead of a lookup.
 *
 * The store is split by concern under `state/containers/`: the cache and what is read off it
 * (`cache.ts`), the listings (`levels.ts`), lookups by id (`lookup.ts`), the structural writes and
 * their undo entries (`edits.ts`), and the push and reconnect (`sync.ts`). This module is the entry
 * point: the sidebar's interaction with the tree, and everything the store exports.
 */

export {
    childrenOf,
    containersById,
    dropContainer,
    expanded,
    hasLoadedChildren,
    homeContainer,
    isExpandable,
    levelPending,
    loadingChildren,
    roots,
    selectedContainerId,
    sharedRoots,
    topLevel,
    topLevelPending
} from "@/state/containers/cache";
export {
    ensureChildren,
    hasMoreChildren,
    listChildrenPage,
    loadMoreChildren,
    loadRoots
} from "@/state/containers/levels";
export {
    containerAvailable,
    containerPresence,
    ensureContainer,
    findContainer,
    findContainers,
    loadAncestors
} from "@/state/containers/lookup";
export {
    copy,
    create,
    createConfigured,
    link,
    move,
    reconfigure,
    recordAdded,
    remove,
    rename,
    setAppearance
} from "@/state/containers/edits";
export { placeWritten, resetContainers } from "@/state/containers/sync";

/**
 * Where a row is drawn. Two rows naming one container in two sections are two rows.
 *
 * The sidebar has three trees (§6.2): the tree itself, the favourites above it and what other people
 * have shared below. Being open is a property of the **row**, so a folder expanded in the favourites
 * must not open the same folder in the tree. The main tree's key is the bare id; the other two carry a
 * prefix.
 */
export type TreeScope = "tree" | "favourites" | "shared";

/** The identity of a row in one of the sidebar's trees: the bare id in the main tree, prefixed in the others. */
export function rowKey(scope: TreeScope, id: string): string {
    return scope === "tree" ? id : `${scope}:${id}`;
}

/**
 * Puts containers into the cache that no listing of this account's own would ever return.
 *
 * Exactly one caller: the Shared section (`state/sharing.ts`), whose rows live in somebody else's
 * tree. Everything else arrives through a listing or a fetch, which cache themselves.
 */
export function adopt(items: readonly Container[]): void {
    for (const item of items) {
        cache(item);
    }
}

// --- interaction ------------------------------------------------------------------------------------

/**
 * Opens or shuts one **row**, and loads the children of whatever that row is showing.
 *
 * The two are the same id everywhere except a link (§2.3), where they are deliberately not: a link is a
 * second row naming a container that lives somewhere else, so it is open or shut on its own, while the
 * children under it are still the target's, loaded once and shared.
 */
export function toggleExpanded(id: string, childrenOfId: string = id): void {
    if (expanded.has(id)) {
        expanded.delete(id);
        return;
    }
    expanded.add(id);
    void loadChildren(childrenOfId);
}

/** Selects a sidebar row. Nothing is revealed or opened; see {@link reveal} for that. */
export function select(id: string): void {
    selectedId.value = id;
}

/**
 * Puts a container in front of the user *in the tree*: selects it, and opens every ancestor between it
 * and the top level so the row is actually on screen.
 *
 * Only ancestors already in the cache can be walked — `loadAncestors` is what fetches the chain, and
 * `auto-reveal.ts` calls it first. The walk stops where the cache does, which is also the top of a
 * share: the parent of something shared out of somebody else's tree is a folder this account may not
 * read, and following it was a 404 and a toast every time a shared document was opened.
 */
export function reveal(id: string, options: { expand?: boolean } = {}): void {
    select(id);
    const container = containersById.get(id);
    if (options.expand === true && container && isExpandable(container)) {
        openEverywhere(id);
    }
    const ancestors: string[] = [];
    let current = containersById.get(id)?.parentId ?? null;
    while (current && containersById.has(current) && !ancestors.includes(current)) {
        ancestors.push(current);
        current = containersById.get(current)?.parentId ?? null;
    }
    // Top down, so each level's children are already being fetched when the next one is opened.
    for (const ancestor of ancestors.reverse()) {
        openEverywhere(ancestor);
    }
}

/**
 * Opens a row in every tree it might be drawn in: its own, or the Shared section when it lives under
 * something somebody else shared. Nothing here knows which, so both keys are opened. The favourites are
 * deliberately not among them — switching tabs is not a reason to unfold somebody's shortcuts.
 */
function openEverywhere(id: string): void {
    for (const scope of ["tree", "shared"] as const) {
        const key = rowKey(scope, id);
        if (!expanded.has(key)) {
            toggleExpanded(key, id);
        }
    }
}

/**
 * Fills in the levels between the top and `id` until each one actually holds the next, so that a row
 * a long way down a large folder is **drawn** rather than merely revealed.
 *
 * A level arrives one page at a time (see {@link loadMoreChildren}) and the sidebar asks for the page
 * after the one it is showing when a reader scrolls near the end of it. Nobody scrolls on the way to a
 * reveal. So switching to a tab whose container is the six hundredth thing in its folder opened every
 * level correctly, drew the "more" line exactly where the row should have been, and then waited out
 * its attempts on an element that was never going to appear — which reads as "it expands the folder
 * and highlights nothing". This is the scrolling a reader would have done, done up front.
 *
 * Bounded three ways, because paging towards a row the server never returns must not become a loop: a
 * level stops as soon as it holds the child, a page that leaves the cursor where it was ends the walk
 * rather than being asked for again, and {@link PAGES_TO_REACH_A_ROW} caps the rest.
 *
 * It is not part of {@link reveal}, which is synchronous and is what the tree itself calls. Reaching a
 * row is a walk with requests in it; opening the levels above one is not.
 */
export async function loadPathTo(id: string): Promise<void> {
    for (const [parentId, childId] of pathTo(id)) {
        await pageUntilListed(parentId, childId);
    }
}

/** How far a reveal will page into one level before it gives up and leaves the reader where they are. */
const PAGES_TO_REACH_A_ROW = 20;

/**
 * The (parent, child) steps from the top of what the cache knows down to `id`, top first — the same
 * walk {@link reveal} makes to open them, which is why it stops in the same place.
 */
function pathTo(id: string): [string, string][] {
    const steps: [string, string][] = [];
    const seen = new Set<string>([id]);
    let child = id;
    let parent = containersById.get(id)?.parentId ?? null;
    while (parent && containersById.has(parent) && !seen.has(parent)) {
        steps.push([parent, child]);
        seen.add(parent);
        child = parent;
        parent = containersById.get(parent)?.parentId ?? null;
    }
    return steps.reverse();
}

async function pageUntilListed(parentId: string, childId: string): Promise<void> {
    for (let page = 0; page < PAGES_TO_REACH_A_ROW; page += 1) {
        // Whatever `reveal` set going a moment ago, before asking whether the level holds the row: the
        // first page of a level being opened right now is the commonest answer to that question.
        await childrenInFlight.get(parentId);
        if (childIds.get(parentId)?.includes(childId)) {
            return;
        }
        const cursor = nextChildCursor.get(parentId);
        if (!cursor) {
            // The level is complete and the row is not in it. It was deleted, moved, or belongs to a
            // listing this account cannot see; either way there is nothing further to fetch.
            return;
        }
        await loadMoreChildren(parentId);
        if (nextChildCursor.get(parentId) === cursor) {
            // The page did not land — a refusal, a dropped connection. Asking again is the same request.
            return;
        }
    }
}
