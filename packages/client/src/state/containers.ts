import { api, currentUser } from "@/state/auth";
import { ApiRequestError } from "@/lib/api";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
import { compareSiblings, wouldCreateCycle } from "@note/container-model";
import type { Container, LabelColor, SyncContainers } from "@note/protocol";
import { computed, reactive, ref, watch, type ComputedRef } from "vue";
import { toast } from "vue-sonner";

/**
 * The container tree, as a module-scope singleton in the same style as `state/auth.ts`: plain refs,
 * no store framework. There is exactly one tree per tab and every consumer — sidebar, breadcrumbs,
 * later the pane layout — wants the same cache, so instances would only add ceremony.
 *
 * The cache is flat (`containersById` plus a parent → ordered ids index) rather than a nested tree,
 * because the sidebar loads levels lazily (Note.md §6.2) and a nested structure would make "patch the
 * container the server just told me changed" a search instead of a lookup.
 */

/** Every container we have seen, whether or not it is currently visible. */
export const containersById = reactive(new Map<string, Container>());

/** parentId → child ids in tree order. Only present for parents whose children were fetched. */
const childIds = reactive(new Map<string, string[]>());

const rootIds = ref<string[]>([]);

/** Ids the user has opened in the sidebar. */
export const expanded = reactive(new Set<string>());

/** Parents with a children request in flight — the row shows a skeleton while it is here. */
export const loadingChildren = reactive(new Set<string>());

/** Parents whose children have been fetched at least once; the guard that keeps loading lazy. */
const loadedChildren = reactive(new Set<string>());

const selectedId = ref<string | undefined>(undefined);
const rootsLoading = ref(false);
const rootsLoaded = ref(false);

export const selectedContainerId = computed(() => selectedId.value);
export const selectedContainer = computed(() => (selectedId.value ? containersById.get(selectedId.value) : undefined));
export const rootsPending = computed(() => rootsLoading.value && !rootsLoaded.value);

export const roots: ComputedRef<Container[]> = computed(() => resolve(rootIds.value));

/**
 * The user's own root (Note.md §3.2: "one private root per user plus shared roots").
 *
 * The sidebar does not draw it as a row. The spec says the top level *is* a directory container, and
 * a directory you are inside is not a thing you click — it is the surface everything else sits on. So
 * this container is the tree's floor: its children are the top level, dropping on the empty space
 * below them moves something into it, and the sidebar's "New…" creates in it. Shown as a row it was
 * an odd first step every path went through, named after nothing the user chose.
 *
 * Identified by owner rather than by position: `roots()` happens to return it first, but a list order
 * is not a contract, and a shared root that sorted ahead of it would silently become "home".
 */
export const homeContainer: ComputedRef<Container | undefined> = computed(() =>
    roots.value.find((root) => root.ownerId === currentUser.value?.id)
);

/** Roots that belong to somebody else and are shared with this user. They *are* drawn as rows. */
export const sharedRoots: ComputedRef<Container[]> = computed(() =>
    roots.value.filter((root) => root.id !== homeContainer.value?.id)
);

/** The top level of the sidebar: what is directly inside the private root. */
export const topLevel: ComputedRef<Container[]> = computed(() =>
    homeContainer.value ? childrenOf(homeContainer.value.id) : []
);

/** True while the top level itself is still arriving — the roots call, or the listing under home. */
export const topLevelPending: ComputedRef<boolean> = computed(() => {
    if (rootsPending.value || !homeContainer.value) {
        return rootsLoading.value || !rootsLoaded.value;
    }
    return loadingChildren.has(homeContainer.value.id) && topLevel.value.length === 0;
});

/**
 * Where a row is drawn. Two rows naming one container in two sections are two rows.
 *
 * The sidebar has three trees now (§6.2): the tree itself, the favourites above it and what other
 * people have shared below. Being open is a property of the **row**, so a folder expanded in the
 * favourites must not open the same folder in the tree — that is one row answering for another, the
 * same fault a link would have if `expanded` were keyed by the container it points at.
 *
 * The main tree's key is the bare id, so `reveal` and everything else that thinks in container ids
 * goes on working unchanged; the other two carry a prefix.
 */
export type TreeScope = "tree" | "favourites" | "shared";

export function rowKey(scope: TreeScope, id: string): string {
    return scope === "tree" ? id : `${scope}:${id}`;
}

/**
 * Puts containers into the cache that no listing of this account's own would ever return.
 *
 * Exactly one caller: the Shared section (`state/sharing.ts`), whose rows live in somebody else's
 * tree. Everything else in the sidebar arrives through a listing or a fetch, which cache themselves.
 */
export function adopt(items: readonly Container[]): void {
    for (const item of items) {
        cache(item);
    }
}

/** The loaded children of a container, in tree order. Empty until it has been expanded once. */
export function childrenOf(id: string): Container[] {
    return resolve(childIds.get(id) ?? []);
}

export function hasLoadedChildren(id: string): boolean {
    return loadedChildren.has(id);
}

/**
 * Whether to offer an expander. Once children have been loaded the cache knows the truth; before
 * that the server's `hasChildren` is trusted. Roots are always expandable, so that the tree is never
 * a dead end on first paint.
 */
export function isExpandable(container: Container): boolean {
    if (container.parentId === null || expanded.has(container.id)) {
        // An open row keeps its chevron even once it turns out to be empty, otherwise the only way to
        // close it again would be to reload.
        return true;
    }
    if (loadedChildren.has(container.id)) {
        return (childIds.get(container.id)?.length ?? 0) > 0;
    }
    return container.hasChildren;
}

// --- loading ----------------------------------------------------------------------------------------

export async function loadRoots(): Promise<void> {
    if (rootsLoading.value) {
        return;
    }
    rootsLoading.value = true;
    outOfReach.clear();
    try {
        const items = await api.listRoots();
        for (const item of items) {
            cache(item);
        }
        rootIds.value = items.map((item) => item.id);
        rootsLoaded.value = true;

        // The private root is never drawn, so nobody will ever expand it — and an unexpanded root is
        // an empty sidebar. Its one level is fetched here instead, which keeps every *other* level
        // lazy exactly as §6.2 asks.
        const home = items.find((item) => item.ownerId === currentUser.value?.id);
        if (home) {
            expanded.add(home.id);
            await loadChildren(home.id, true);
        }
    } catch (error) {
        report("Could not load the container tree", error);
    } finally {
        rootsLoading.value = false;
    }
}

/** Fetches exactly one level. Grandchildren wait until their own parent is expanded (§6.2). */
/**
 * Fetches a container's children unless they are already cached. For a view that browses the tree
 * without *being* the sidebar — the container picker — which needs the loading but not the sidebar's
 * expansion state: two trees on screen must be able to be open at different places.
 */
export function ensureChildren(parentId: string): Promise<void> {
    return loadChildren(parentId);
}

/**
 * How many children a request asks for. The server's maximum, because the cost of a level is round
 * trips rather than rows: 8232 children were 42 requests at the old 200 and are 17 at this.
 */
const PAGE = 500;

/**
 * Where the next page of a parent's children starts, for the parents that have one. Its presence is
 * the answer to "is there more of this level", which the sidebar draws as a line at the end of it.
 */
const nextChildCursor = reactive(new Map<string, string>());
/** How many pages of each parent have been taken, so a refresh restores what was there. */
const childPages = new Map<string, number>();

/** Whether the server has more children of this container than the store has asked for. */
export function hasMoreChildren(id: string): boolean {
    return nextChildCursor.has(id);
}

function rememberCursor(parentId: string, cursor: string | undefined): void {
    if (cursor) {
        nextChildCursor.set(parentId, cursor);
    } else {
        nextChildCursor.delete(parentId);
    }
}

/**
 * The **first** page of a level, or as many pages as it had before when refreshing.
 *
 * Opening a level used to fetch all of it before drawing any of it, which for a directory of eight
 * thousand was seventeen round trips and about three seconds of nothing happening. The rest arrives
 * through {@link loadMoreChildren} as the level is scrolled, so what a person waits for is one
 * request rather than the size of the folder.
 *
 * A refresh — after a create, a move, or somebody else's change on the socket — takes the pages the
 * level already had rather than dropping back to one. Resetting would be correct and would shorten
 * the list under a reader who had scrolled into it, which is worse than the requests it saves.
 */
async function loadChildren(parentId: string, force = false): Promise<void> {
    if (loadingChildren.has(parentId) || (!force && loadedChildren.has(parentId))) {
        return;
    }
    loadingChildren.add(parentId);
    try {
        const items: Container[] = [];
        let after: string | undefined;
        // Bounded so a server that never stops handing out cursors cannot spin the tab.
        const wanted = force ? Math.min(50, Math.max(1, childPages.get(parentId) ?? 1)) : 1;
        let taken = 0;
        for (; taken < wanted; taken += 1) {
            const result = await api.listChildren(parentId, { limit: PAGE, ...(after ? { after } : {}) });
            items.push(...result.items);
            after = result.nextCursor ?? undefined;
            if (!after) {
                taken += 1;
                break;
            }
        }
        childPages.set(parentId, taken);
        rememberCursor(parentId, after);
        adoptChildren(parentId, items);
    } catch (error) {
        // Access revoked, or the container is gone: it is no longer part of this user's tree, which
        // is a fact rather than a failure. `refresh` has always answered a 403/404 that way; a
        // listing did not, so revoking a share while somebody had the folder open raised a toast
        // blaming the network for a decision somebody had just made on purpose.
        if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
            forget(parentId);
            return;
        }
        report("Could not load the contents of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
}

/**
 * The next page of a level already open, appended.
 *
 * Called by the sidebar when its window reaches the end of what has been fetched. It appends rather
 * than adopting, because adopting prunes anything not in the list it was given — which for a page is
 * every row above it.
 */
export async function loadMoreChildren(parentId: string): Promise<void> {
    const after = nextChildCursor.get(parentId);
    if (!after || loadingChildren.has(parentId)) {
        return;
    }
    loadingChildren.add(parentId);
    try {
        const result = await api.listChildren(parentId, { limit: PAGE, after });
        rememberCursor(parentId, result.nextCursor ?? undefined);
        childPages.set(parentId, (childPages.get(parentId) ?? 1) + 1);
        appendChildren(parentId, result.items);
    } catch (error) {
        report("Could not load the rest of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
}

/** Adds a page to a level, leaving everything already there alone. */
function appendChildren(parentId: string, items: Container[]): void {
    for (const item of items) {
        cache(item);
    }
    const known = new Set(childIds.get(parentId) ?? []);
    const merged = [...(childIds.get(parentId) ?? [])];
    for (const item of items) {
        if (!known.has(item.id)) {
            merged.push(item.id);
        }
    }
    // Sorted rather than concatenated: a page arrives in order, but a container created while the
    // level was open is already in the list at a position the server has not been asked about.
    childIds.set(
        parentId,
        resolve(merged)
            .sort(compareSiblings)
            .map((item) => item.id)
    );
}

function adoptChildren(parentId: string, items: Container[]): void {
    const previous = childIds.get(parentId) ?? [];
    const kept = new Set(items.map((item) => item.id));
    for (const id of previous) {
        if (kept.has(id)) {
            continue;
        }
        const stale = containersById.get(id);
        if (stale && stale.parentId !== parentId) {
            // It moved to a parent we already know about; unlinking it here is enough, and dropping
            // it would throw away a subtree — and the selection — that is still perfectly valid.
            continue;
        }
        // Really gone from this listing: deleted, or no longer readable.
        forget(id);
    }
    for (const item of items) {
        cache(item);
    }
    childIds.set(
        parentId,
        [...items].sort(compareSiblings).map((item) => item.id)
    );
    loadedChildren.add(parentId);

    // Having listed them, we know the truth about the expander, whatever the parent's DTO claimed.
    const parent = containersById.get(parentId);
    if (parent && parent.hasChildren !== items.length > 0) {
        containersById.set(parentId, { ...parent, hasChildren: items.length > 0 });
    }
}

// --- interaction ------------------------------------------------------------------------------------

/**
 * Opens or shuts one **row**, and loads the children of whatever that row is showing.
 *
 * The two are the same id everywhere except a link (§2.3), where they are deliberately not: a link
 * is a second row naming a container that lives somewhere else, so it is open or shut on its own —
 * expanding a link to Projects used to expand Projects itself, which is one row answering for two —
 * while the children under it are still the target's, loaded once and shared.
 */
export function toggleExpanded(id: string, childrenOfId: string = id): void {
    if (expanded.has(id)) {
        expanded.delete(id);
        return;
    }
    expanded.add(id);
    if (!loadedChildren.has(childrenOfId)) {
        void loadChildren(childrenOfId);
    }
}

export function select(id: string): void {
    selectedId.value = id;
}

/**
 * Puts a container in front of the user *in the tree*: selects it, and opens every ancestor between
 * it and the top level so the row is actually on screen.
 *
 * This is what "opening" means for a structural container — one that has no view — and it is also the
 * honest answer for a search hit deep in a subtree nobody has expanded. Only ancestors already in the
 * cache can be walked: a container fetched by id knows its parent, but not its parent's parent, so a
 * hit from a branch the tree has never seen reveals as far up as it can and no further. Loading the
 * whole chain would be a request per level for a row the user may not even look at.
 */
export function reveal(id: string, options: { expand?: boolean } = {}): void {
    select(id);
    // Expanded only if there is something to expand: a level with nothing in it draws no chevron, so
    // opening one would leave a row that cannot be closed the way it was opened.
    const container = containersById.get(id);
    if (options.expand === true && container && isExpandable(container)) {
        openEverywhere(id);
    }
    const ancestors: string[] = [];
    let current = containersById.get(id)?.parentId ?? null;
    /*
     * **The walk stops where the cache does**, which is the top of a share.
     *
     * A container somebody shared out of their own tree has a `parentId` naming a folder — often
     * their private root — that this account cannot read at all. Following it produced a `GET` and a
     * `children` call that both answered 404, a warning in the console and a toast reading "Could not
     * load the contents of that container", every time a shared document was opened. `loadAncestors`
     * has always stopped at the first ancestor it may not read; this walk went one further, because
     * it reads `parentId` rather than fetching, and an id it cannot resolve looked the same as one it
     * had simply not needed yet.
     */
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
 * Opens a row in every tree it might be drawn in.
 *
 * Being open belongs to the row rather than to the container ({@link rowKey}), and a container
 * reached by auto-reveal can be in either of two of the sidebar's trees: its own, or the Shared
 * section, when it lives under something somebody else shared. Nothing here knows which — that is the
 * Shared section's own answer, and asking it from this module would be a cycle — so both keys are
 * opened. The one that names a row nobody is drawing costs an entry in a set.
 *
 * The **favourites** are deliberately not among them: those are a person's shortcuts, and switching
 * tabs is not a reason to unfold somebody's list of them.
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
 * Returns a container, fetching it if the tree has not reached it yet. Plugins and capability calls
 * name containers the sidebar may never have listed, and a 403 from here is how the server's ACL
 * answers "you may not touch that" — it is not caught, on purpose.
 */
export async function ensureContainer(id: string): Promise<Container> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    const fetched = await api.getContainer(id);
    // A deleted row is **readable** on purpose (see `cache`), and it is not a container anybody can be
    // handed: `cache` refuses to store it, so returning it here produced callers holding something the
    // rest of the shell denies all knowledge of. An embed of a deleted event was the way this showed
    // up — the fetch succeeded, the cache stayed empty, and the host drew "no plugin provides the
    // container type ``" with an empty type, blaming the plugin registry for a container that is gone.
    if (fetched.deletedAt) {
        throw new Error("That container has been deleted");
    }
    cache(fetched);
    return fetched;
}

/**
 * A container, or nothing — **asked in a way that does not raise a 404**.
 *
 * The platform answers "you may not read this" and "this does not exist" identically and with a 404,
 * on purpose (`AclService.require`): telling them apart would tell somebody probing for ids which of
 * their guesses were real. That is right, and it means every ordinary `GET` for a container that
 * turns out not to be ours is a **red line in the browser console** — which the person using the
 * product sees, cannot act on, and reasonably reads as something being broken.
 *
 * There are three places that ask about a container they have every reason to expect not to get:
 * the walk up from something somebody shared, an embed pointing at a page that was not shared with
 * the reader, and a tab opening either of those. All three are ordinary states of a product with
 * sharing in it, not faults.
 *
 * So they ask the **batch** route instead (ADR 0059). It answers 200 with whatever of the set the
 * caller may read, so "not yours" arrives as an id missing from a map rather than as an error status
 * — the same information, through a door that is not an exception. A deleted row is absent here for
 * the same reason {@link ensureContainer} refuses one: `cache` will not store it, so handing it back
 * would produce callers holding something the rest of the shell denies all knowledge of.
 */
export async function findContainer(id: string): Promise<Container | undefined> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    let found: Container | undefined;
    try {
        found = (await api.getContainers([id])).get(id);
    } catch {
        /*
         * **The batch route may simply not be answerable**, and offline it usually is not.
         *
         * The desktop copy is keyed by the URL a client asked with (ADR 0041), and a batch URL
         * carries the ids in its query string — so the copy holds a row under `/api/containers/<id>`
         * and has never seen the batch URL that names it beside four others. Falling through to the
         * single-container route is what keeps a copied container openable with no server; it is the
         * *online* path that has to avoid the 404, because that is where a console is being read.
         */
        try {
            found = await api.getContainer(id);
        } catch (error) {
            logger.debug("could not look up a container", id, error);
            return undefined;
        }
    }
    if (!found || found.deletedAt) {
        return undefined;
    }
    cache(found);
    return found;
}

/**
 * Where a container sits, from the root down to its parent — the answer to "where is this thing?"
 * for something the user is looking at somewhere other than where it lives.
 *
 * A request per level, which is the price of a flat cache with no path endpoint behind it, and it is
 * paid at most once per ancestor for the whole tab: each fetch lands in `containersById`, so the
 * second embed from the same folder resolves without touching the network.
 *
 * Stops on the first ancestor it may not read rather than failing. A container shared out of somebody
 * else's tree is exactly the case where the location matters most, and the visible part of the path is
 * a better answer than none — the reader gets "… / Handover" instead of nothing, and never learns the
 * title of a folder they have no access to.
 */
export async function loadAncestors(id: string, limit = 8): Promise<Container[]> {
    const chain: Container[] = [];
    const seen = new Set<string>([id]);
    let next = containersById.get(id)?.parentId ?? null;
    while (next && chain.length < limit && !seen.has(next) && !outOfReach.has(next)) {
        seen.add(next);
        const parent = await findContainer(next);
        if (!parent) {
            // Remembered, not merely given up on. The parent of a shared folder is the sharer's own
            // root, and the tree follows the panes — so without this every switch to a tab inside a
            // share asked about it again, on every reveal, for ever.
            outOfReach.add(next);
            break;
        }
        chain.unshift(parent);
        next = parent.parentId;
    }
    return chain;
}

/**
 * Ancestors this account turned out not to be able to read — the container a share hangs under.
 *
 * Cleared whenever the roots are reloaded, which is sign-in and every reconnect: that is the moment
 * "what can I see" may have changed underneath us, and it is cheap to find out again then rather than
 * on every reveal.
 */
const outOfReach = new Set<string>();

/**
 * Creation is server-confirmed rather than optimistic: the id, the sort key and the resolved icon all
 * come from the server, and a fake row that later jumps to a different position is worse than a short
 * wait. Returns the new container so the caller can start an inline rename on it.
 */
export async function create(parentId: string, type: string, title: string): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title });
        cache(created);
        expanded.add(parentId);
        await place(created);
        return created;
    } catch (error) {
        report("Could not create that container", error);
        return undefined;
    }
}

/**
 * Creates a container that had to be **configured** first — a mail account, a chat server (ADR 0010).
 *
 * Separate from {@link create} because the two differ in everything except the word: this one arrives
 * with a title the user chose and a configuration they filled in, and it must not start an inline
 * rename afterwards. Credentials among the answers are split out and encrypted by the server; nothing
 * here knows which those are, which is deliberate.
 */
export async function createConfigured(
    parentId: string,
    type: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title, config });
        cache(created);
        expanded.add(parentId);
        await place(created);
        return created;
    } catch (error) {
        report("Could not create that container", error);
        return undefined;
    }
}

/** Rewrites a configured container's answers — the same split happens on the way in. */
export async function reconfigure(
    id: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const updated = await api.updateContainer(id, { title, config });
        cache(updated);
        return updated;
    } catch (error) {
        report("Could not save that configuration", error);
        return undefined;
    }
}

/**
 * Duplicates a container into another one — what pasting something that was copied does. Shallow:
 * see the server's `ContainerService.copy`, which is where the rule and its reasons live.
 */
export async function copy(id: string, parentId: string, index?: number): Promise<void> {
    try {
        const created = await api.copyContainer(id, index === undefined ? { parentId } : { parentId, index });
        cache(created);
        expanded.add(parentId);
        await place(created);
    } catch (error) {
        report("Could not copy that container", error);
    }
}

/**
 * Puts a **link** to a container somewhere else in the tree (§2.3) — what dropping a chat into a
 * directory does, where moving it is not allowed.
 *
 * Created and then moved, in two calls, because creation appends: a link dropped between two rows
 * belongs where it was dropped. The second call is skipped when there is nowhere in particular to be.
 */
export async function link(targetId: string, parentId: string, index?: number): Promise<void> {
    try {
        let created = await api.createContainer({ parentId, type: "link", title: "", linkTo: targetId });
        cache(created);
        if (index !== undefined) {
            created = await api.moveContainer(created.id, { parentId, index });
            cache(created);
        }
        expanded.add(parentId);
        await place(created);
    } catch (error) {
        report("Could not link that container", error);
    }
}

/**
 * Icon and colour, optimistically, for the same reason a rename is: nothing about them can be
 * refused, and a row that lags the dialog closing reads as the dialog not having worked.
 */
export async function setAppearance(
    id: string,
    patch: { icon?: string | null; color?: LabelColor | null }
): Promise<void> {
    const existing = containersById.get(id);
    if (!existing || Object.keys(patch).length === 0) {
        return;
    }
    containersById.set(id, { ...existing, ...patch });
    try {
        cache(await api.updateContainer(id, patch));
    } catch (error) {
        containersById.set(id, existing);
        report("Could not change that appearance", error);
    }
}

/** Renaming is optimistic: it cannot fail structurally, and the row must not lag the keystroke. */
export async function rename(id: string, title: string): Promise<void> {
    const existing = containersById.get(id);
    if (!existing || existing.title === title) {
        return;
    }
    containersById.set(id, { ...existing, title });
    try {
        cache(await api.updateContainer(id, { title }));
    } catch (error) {
        containersById.set(id, existing);
        report("Could not rename that container", error);
    }
}

/**
 * Moving is server-confirmed: the sort key is computed there, and the cycle check is authoritative
 * there. The local {@link wouldCreateCycle} check only exists so an impossible drop is never offered.
 */
export async function move(id: string, parentId: string, index?: number): Promise<void> {
    const container = containersById.get(id);
    if (!container) {
        return;
    }
    if (wouldCreateCycle(id, parentId, containersById)) {
        toast.error("A container cannot be moved into itself");
        return;
    }
    const previousParentId = container.parentId;
    try {
        const moved = await api.moveContainer(id, index === undefined ? { parentId } : { parentId, index });
        cache(moved);
        expanded.add(parentId);
        await place(moved, previousParentId, true);
    } catch (error) {
        report("Could not move that container", error);
    }
}

export async function remove(id: string): Promise<void> {
    try {
        await api.deleteContainer(id);
        forget(id);
    } catch (error) {
        report("Could not delete that container", error);
    }
}

export async function restore(id: string): Promise<void> {
    try {
        const restored = await api.restoreContainer(id);
        cache(restored);
        if (restored.parentId && loadedChildren.has(restored.parentId)) {
            await loadChildren(restored.parentId, true);
        }
    } catch (error) {
        report("Could not restore that container", error);
    }
}

// --- reconciliation ---------------------------------------------------------------------------------

/**
 * A batch of containers, pushed (ADR 0137).
 *
 * **This replaced `reconcile`, and with it the fifty-millisecond debouncer and every refetch it
 * scheduled.** What used to arrive was a `containerChanged` nudge — an id and a word for what kind of
 * change it was — so the only thing a client could do with one was ask the server what had actually
 * happened. Three places in this shell did exactly that, each with a debouncer of its own, because a
 * burst of nudges would otherwise be a burst of requests, and the burst is how changes actually
 * arrive: a mirror pass finishing, a bulk move, a workflow writing its results. Measured at the time:
 * **25 renames became 25 requests in every open window**, and 25 creations into one folder became 25
 * listings *of the same folder*, each one throwing away the answer the last had just fetched.
 *
 * The row arrives now, so there is nothing to ask and nothing to coalesce — twenty-five renames are
 * twenty-five rows in however many frames the server chose, and the work is a map write each. A
 * rename is `cache`, a move is a relink, a deletion is `forget`, and all three are synchronous, which
 * is what the old code wanted anyway and said so: "a row must leave the sidebar the moment it is
 * deleted rather than fifty milliseconds later". It is now true of the other two as well.
 *
 * **What is dropped, and why that is not a gap.** The server sends a row to everyone who may read it,
 * which includes containers this window has never heard of and does not want in memory. The rule is
 * the one the nudge path already used: keep a row this window knows, or one whose level is open;
 * ignore the rest. A level that is opened later is listed, and the listing carries it.
 */
function applyPushed(batch: SyncContainers): void {
    for (const row of batch.rows) {
        // Truthiness, not `!== null`: a row is in the trash when it says so, and a field an older
        // server did not send is not a deletion.
        if (row.deletedAt) {
            if (containersById.has(row.id)) {
                forget(row.id);
            }
            continue;
        }
        const known = containersById.get(row.id);
        const parentIsOpen = row.parentId !== null && loadedChildren.has(row.parentId);
        if (!known && !parentIsOpen) {
            // Not ours to hold yet. A parent that is merely *known* still learns it has something in
            // it, so a collapsed row grows a chevron — the case that made this matter is a document's
            // sections (ADR 0011), created by the server as you type into a row nobody has expanded.
            if (row.parentId !== null && containersById.has(row.parentId)) {
                markHasChildren(row.parentId);
            }
            continue;
        }
        const previousParentId = known?.parentId ?? null;
        cache(row);
        // `cache` refuses nothing here — the row is live — so it is in the map, and the only thing
        // left is where it sits.
        if (containersById.has(row.id)) {
            relink(row, previousParentId, known !== undefined);
        }
    }
    for (const id of batch.removed) {
        // Not permission-filtered by the server, because there is no row left to check one against
        // (ADR 0125). A window acts on the ids it holds and ignores the rest.
        if (containersById.has(id)) {
            forget(id);
        }
    }
}

/**
 * Puts a pushed row in the right place among its siblings, and takes it out of where it was.
 *
 * The ordering is `compareSiblings`, the same comparison a listing is sorted by, so a container
 * created elsewhere lands where the next listing would have put it rather than at the end.
 */
/**
 * Puts a row this window has just been handed into the level it belongs to.
 *
 * **Rather than re-listing that level**, which is what these four did and what the push made
 * unnecessary: the server's answer to a create, a copy, a link or a move *is* the authoritative row,
 * sort key and all, so the position it should take is already known here. Re-fetching asked the same
 * question twice — and `loadChildren(force)` replays every page the level had, so making something in
 * a folder somebody had scrolled deep into cost up to fifty requests for one new row.
 *
 * It is the same {@link relink} the push uses, which is the point: one placement rule, whether a row
 * arrived because this window asked for it or because somebody else changed it.
 *
 * **With one thing `relink` alone will not do**, and it cost five browser tests to find: a row whose
 * level this window has never listed is *not* added there, only counted, because a pushed row for a
 * folder nobody has opened has no business loading it. That is right for the push and wrong here —
 * these four callers have just put something into a level they are about to show, and dropping a
 * container onto a closed folder left the folder with a chevron and nothing under it. So when the
 * level is unknown it is fetched: **one page**, not the fifty a forced reload would replay.
 */
async function place(row: Container, previousParentId: string | null = null, wasKnown = false): Promise<void> {
    relink(row, previousParentId, wasKnown);
    if (row.parentId !== null && !loadedChildren.has(row.parentId)) {
        await ensureChildren(row.parentId);
    }
}

function relink(row: Container, previousParentId: string | null, wasKnown: boolean): void {
    if (previousParentId !== null && previousParentId !== row.parentId) {
        const siblings = childIds.get(previousParentId);
        if (siblings) {
            childIds.set(
                previousParentId,
                siblings.filter((siblingId) => siblingId !== row.id)
            );
        }
    }
    if (row.parentId === null) {
        /*
         * A root, and deliberately not added here.
         *
         * `rootIds` is not "every container with no parent" — it is what `GET /api/containers/roots`
         * answers, which is this account's own root first and then the roots other people have
         * shared, in an order this window cannot reconstruct. A root that is *already* known has just
         * had its row updated by `cache` above, which is all a rename needs; a genuinely new one is
         * rare and arrives with the `loadRoots` on the next reconnect.
         */
        return;
    }
    if (!loadedChildren.has(row.parentId)) {
        markHasChildren(row.parentId);
        return;
    }
    const siblings = childIds.get(row.parentId) ?? [];
    if (wasKnown && siblings.includes(row.id)) {
        // Already in the level. Re-sorted anyway: a rename moves a row in a title-ordered listing.
        childIds.set(
            row.parentId,
            resolve(siblings)
                .sort(compareSiblings)
                .map((item) => item.id)
        );
        return;
    }
    childIds.set(
        row.parentId,
        resolve([...siblings, row.id])
            .sort(compareSiblings)
            .map((item) => item.id)
    );
    markHasChildren(row.parentId);
}

/**
 * The same question about many containers, as one request instead of one each.
 *
 * This runs on every reconnect, over every container the tree is holding without a listing behind it
 * — a tab opened by its own link, anything under a collapsed parent — and that set grows with how
 * long the window has been used rather than with anything on screen. As a `Promise.all` of single
 * `GET`s it was a burst at the exact moment the network has just come back, which is the worst moment
 * to send one: the connection is fresh, its capacity is unknown, and the
 * frames the socket is about to replay are queued behind them.
 *
 * The **batch** route (ADR 0059), for the second reason it exists as well as the first: an orphan may
 * have been shared out from under this account while the socket was down, and asking about it one id
 * at a time answers that with a 404 and a red line in the console for something that is an ordinary
 * state of a product with sharing in it. Here "not yours any more" arrives as an id missing from the
 * map, which is the same information through a door that is not an exception, rather than as a 403 or
 * a 404 this window can do nothing with.
 *
 * A request that fails outright forgets **nothing**. Absence is only an answer when the server
 * answered; a network that has dropped again mid-reconnect says nothing about who may read what, and
 * treating it as though it did would empty the tree.
 */
async function refreshAll(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) {
        return;
    }
    let found: Map<string, Container>;
    try {
        found = await api.getContainers(ids);
    } catch (error) {
        logger.warn("could not refresh the tree after reconnecting", error);
        return;
    }
    for (const id of ids) {
        const container = found.get(id);
        if (container) {
            // `cache` refuses a deleted row and forgets what it had, so a container deleted while the
            // socket was down leaves here the same way one whose grant was revoked does.
            cache(container);
        } else {
            forget(id);
        }
    }
}

connection.on((message) => {
    if (message.channel === "sync" && message.type === "containers") {
        applyPushed(message);
    }
});

/**
 * A reconnect means we missed every change frame in between, so the visible part of the tree is
 * refetched. Only what is actually open is reloaded — lazy loading is not undone by a reconnect.
 */
watch(connection.state, (state, previous) => {
    if (state !== "open" || previous === "open" || !rootsLoaded.value) {
        return;
    }
    void (async () => {
        await loadRoots();
        for (const id of [...expanded]) {
            if (containersById.has(id)) {
                await loadChildren(id, true);
            }
        }
        /**
         * And everything the levels above did not cover.
         *
         * A container reached by its own link, or one whose parent is collapsed, is cached without
         * any listing standing behind it — so no reload ever asks about it again, and a **tab**
         * showing one went on showing it long after it had been deleted. That is how a mail read in
         * one tab kept offering Reply two hours after the mirror had removed it, and answering it
         * failed with "Cannot create inside a deleted container".
         *
         * Bounded by what is open rather than by the tree: containers that came from a listing have
         * their level reloaded above, which is the same question asked once for all of them.
         */
        const orphans = [...containersById.values()].filter(
            (container) => container.parentId && !loadedChildren.has(container.parentId)
        );
        await refreshAll(orphans.map((container) => container.id));
    })();
});

// --- internals --------------------------------------------------------------------------------------

function resolve(ids: readonly string[]): Container[] {
    const items: Container[] = [];
    for (const id of ids) {
        const container = containersById.get(id);
        if (container) {
            items.push(container);
        }
    }
    return items.sort(compareSiblings);
}

/**
 * Writes a container into the cache. `hasChildren` is only ever populated by the children listing, so
 * a fetch that does not know about it must not clear what we already learned.
 */
function cache(container: Container): void {
    /**
     * A soft-deleted container is **not** part of this user's tree, however it was fetched.
     *
     * Deleting is soft and the server keeps such a row *readable* on purpose (restore, and an export
     * that outlives what it exported), so every path that refetches one — `refresh` after a change
     * frame, the reload after a reconnect — used to put it straight back in the cache. A row deleted
     * while this tab was not listening therefore lived on in the sidebar and in whatever tab was
     * showing it, and the first write against it failed with the platform's own words: "Cannot
     * create inside a deleted container".
     *
     * That is not a rare state. A **mirror** deletes containers on its own schedule: a mail expunged
     * or filed upstream, a chat room archived, a wiki page moved. `forget` is what the delete frame
     * itself does, so this is the same answer arriving by a different road.
     */
    if (container.deletedAt) {
        if (containersById.has(container.id)) {
            forget(container.id);
        }
        return;
    }
    const existing = containersById.get(container.id);
    if (existing && existing.title !== container.title) {
        // Announced from here rather than from `rename` so that a rename in another tab — which
        // arrives as a `containerChanged` refetch — reaches plugins on the same code path.
        shellEvents.emit("container.renamed", { containerId: container.id, title: container.title });
    }
    if (existing?.hasChildren && !container.hasChildren && !loadedChildren.has(container.id)) {
        containersById.set(container.id, { ...container, hasChildren: true });
        return;
    }
    containersById.set(container.id, container);
}

/**
 * Notes that a container has something in it, without fetching what.
 *
 * The chevron is the only thing that changes, and the listing behind it is lazy on purpose — a
 * document that grew a section should offer to be opened, not open itself.
 */
function markHasChildren(id: string): void {
    const container = containersById.get(id);
    if (container && !container.hasChildren) {
        containersById.set(id, { ...container, hasChildren: true });
    }
}

/**
 * Takes a container out of the tree this window is drawing, without deleting anything.
 *
 * One caller: giving up a share (`state/sharing.ts`). The row is gone for this account the moment the
 * grant is, and the `aclChanged` frame that would otherwise tell us is not guaranteed to arrive —
 * the person who left may well have been the only subscriber to the thing they just left.
 */
export function dropContainer(id: string): void {
    if (containersById.has(id)) {
        forget(id);
    }
}

/** Drops a container and everything beneath it, and unlinks it from its parent. */
function forget(id: string): void {
    const container = containersById.get(id);
    const parentId = container?.parentId ?? null;
    if (parentId) {
        const siblings = childIds.get(parentId);
        if (siblings) {
            childIds.set(
                parentId,
                siblings.filter((siblingId) => siblingId !== id)
            );
        }
    } else {
        rootIds.value = rootIds.value.filter((rootId) => rootId !== id);
    }

    const stack = [id];
    while (stack.length > 0) {
        const current = stack.pop()!;
        stack.push(...(childIds.get(current) ?? []));
        childIds.delete(current);
        expanded.delete(current);
        loadedChildren.delete(current);
        loadingChildren.delete(current);
        containersById.delete(current);
        // "Gone from this user's tree" — a revoked grant looks the same to a plugin as a deletion,
        // and for a mounted container instance the only correct response is identical either way.
        shellEvents.emit("container.deleted", { containerId: current });
        if (selectedId.value === current) {
            selectedId.value = undefined;
        }
    }
}

function report(message: string, error: unknown): void {
    logger.warn(message, error);
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
