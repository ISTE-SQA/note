import { api, currentUser } from "@/state/auth";
import { ApiRequestError } from "@/lib/api";
import { connection } from "@/lib/connection";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
import { compareSiblings, wouldCreateCycle } from "@note/container-model";
import type { ChildrenSort, Container, ContainerPage, LabelColor, SortDirection, SyncContainers } from "@note/protocol";
import { computed, reactive, ref, toValue, watch, type ComputedRef, type MaybeRefOrGetter, type Ref } from "vue";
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

/**
 * parentId → child ids in tree order.
 *
 * Complete for every parent once {@link copyComplete} is, because the copy carries every container
 * this account may read (ADR 0141) — so a level is a lookup here rather than a listing, and a parent
 * absent from this map has nothing in it rather than nothing fetched yet.
 */
const childIds = reactive(new Map<string, string[]>());

/** Containers with no parent: this account's own root, and the roots other people have shared. */
const rootIds = ref<string[]>([]);

/**
 * What each container embeds, as the copy reported it (ADR 0142).
 *
 * **A hint about what is coming, not a fact anything renders from.** Embeds are still discovered by
 * rendering the document that holds them, exactly as before; this only lets the shell start the
 * embedded plugin's bundle and its document one wave earlier, before the first paint rather than
 * after it. So a stale edge costs a wasted head start and a missing one costs nothing at all — which
 * is what makes it safe for the server to reconcile these *after* a document is written.
 */
const embeds = reactive(new Map<string, string[]>());

/** What this container embeds, best-effort and possibly empty. See {@link embeds}. */
export function embedsOf(id: string): Container[] {
    return resolve(embeds.get(id) ?? []);
}

/** Ids the user has opened in the sidebar. */
export const expanded = reactive(new Set<string>());

/**
 * Whether what is known about this container's children may still grow.
 *
 * A property of the copy rather than of the level (ADR 0141): rows arrive in id order across every
 * level at once, so until the copy is level *any* open level may still be filling. It is what stops
 * a folder drawing itself as empty in the second before its children land, and it was a per-parent
 * request flag when a level was a request.
 */
export function levelPending(_id: string): boolean {
    return !copyComplete.value;
}

/**
 * Where this window's copy stands (ADR 0136), kept so a reconnect asks the feed from here rather
 * than for everything again.
 */
const watermark = ref(0);

/**
 * Whether the server has said the copy is level.
 *
 * It gates exactly one claim: **that a level shown as empty is empty**, rather than not arrived yet.
 * Rows are drawn as they land — they come in id order, which is roughly creation order, so a parent
 * usually precedes its children — and this is what turns "nothing here" from a guess into a fact.
 */
const copyComplete = ref(false);

/** Whether this window has asked for a copy, so a reconnect knows to ask again. */
let copyWanted = false;

/**
 * Whether a `containersSince` is outstanding — asked for and not yet answered `complete`.
 *
 * **Two callers legitimately want a copy at the same moment** and neither knows about the other: the
 * sidebar mounting, and a read for a tab being restored before it does. Without this they sent a
 * frame each, and a server that had done nothing wrong answered both — two ACL scans, two full row
 * sets, one after the other, because a catch-up runs one at a time per connection. On this account
 * that was 165 rows twice; on a large one it is the whole copy twice, on the path of first paint.
 */
let copyInFlight = false;

const selectedId = ref<string | undefined>(undefined);
const rootsLoading = ref(false);
const rootsLoaded = ref(false);

export const selectedContainerId = computed(() => selectedId.value);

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

/**
 * True while the top level itself is still arriving.
 *
 * One question now rather than two: the copy carries the roots and their children in the same
 * batches (ADR 0141), so there is no second listing to wait for behind the first. An empty top level
 * is still pending until the copy is level, which is what stops a workspace drawing itself as empty
 * for the second it takes the first batches to land.
 */
export const topLevelPending: ComputedRef<boolean> = computed(() => {
    if (!rootsLoaded.value || !homeContainer.value) {
        return true;
    }
    return !copyComplete.value && topLevel.value.length === 0;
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

/**
 * Whether what {@link childrenOf} answers for this container is all of it.
 *
 * Which is a property of the copy rather than of the container: every level is known, or none is.
 */
export function hasLoadedChildren(id: string): boolean {
    return copyComplete.value && containersById.has(id);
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
    if (copyComplete.value) {
        return (childIds.get(container.id)?.length ?? 0) > 0;
    }
    // Until the copy is level a container's own row is the better answer: the children may simply
    // not have landed yet, and a chevron that appears late is worse than one that turns out empty.
    return container.hasChildren;
}

// --- the copy ---------------------------------------------------------------------------------------

/**
 * Asks the server for everything this account can read, and keeps asking after a reconnect (ADR 0141).
 *
 * One frame, and then nothing: `since: 0` says this window holds nothing and is answered from the
 * ACL-scoped scan (ADR 0136); a watermark is answered from the change feed (ADR 0124); which of the
 * two applies is the server's decision, because a client is not in a position to know. Every later
 * change to anything in the set arrives on the same frame, so there is one code path for "here is
 * your tree" and "somebody moved a folder".
 *
 * **A scoped connection is not given one** and must not ask. A render token carries one container
 * (ADR 0006) and `containersSince` is refused for it outright rather than narrowed, so the export
 * shell reads its one container over HTTP — see {@link ensureContainer}.
 */
/**
 * Containers a read is waiting on, named to the server so they arrive first (ADR 0141).
 *
 * Bounded by the protocol's own cap, and it is not a queue: what does not fit is not lost, only
 * unhurried — it arrives with the rest of the copy like everything else.
 */
const wantCap = 64;
const wanted = new Set<string>();

function requestCopy(): void {
    if (connection.scope.value !== undefined) {
        return;
    }
    copyWanted = true;
    if (copyInFlight) {
        return;
    }
    copyInFlight = true;
    /*
     * **Sent at the end of the tick, not now.**
     *
     * The reads that need a container first — a tab being restored, the route the shell booted on —
     * all start within the same tick as each other and before the sidebar mounts. Waiting for the
     * microtask queue to drain costs nothing on the wire and is what lets one frame carry all of
     * them, instead of the first read naming itself and the rest waiting for the scan.
     */
    void Promise.resolve().then(() => {
        const want = [...wanted].slice(0, wantCap);
        wanted.clear();
        connection.send({
            channel: "sync",
            type: "containersSince",
            since: watermark.value,
            ...(want.length > 0 && { want })
        });
    });
}

/** Rows for ids, for callers outside this module that hold a set of them — a listing's link targets. */
export function resolveContainers(ids: readonly string[]): Map<string, Container> {
    const found = new Map<string, Container>();
    for (const id of ids) {
        const container = containersById.get(id);
        if (container) {
            found.set(id, container);
        }
    }
    return found;
}

/**
 * A container's title as a listing shows it: a link's is its target's (§2.3).
 *
 * The server computes this in SQL and orders and filters by it, because a wiki category is nothing
 * but links and ordering four hundred of them by the empty string they each store is not an ordering.
 * A link whose target this reader cannot see has no title here, exactly as the server's `coalesce`
 * gives it none — and in the copy "cannot see" and "not present" are the same thing.
 */
function displayedTitle(container: Container): string {
    if (container.linkTo === null) {
        return container.title;
    }
    return containersById.get(container.linkTo)?.title ?? "";
}

/**
 * The comparison a listing is ordered by, matching `ContainerService.children`'s `ORDER BY`.
 *
 * `tree` — the default, and the only one that is a decision somebody made rather than a fact about
 * the row — is the fractional index. Its column is collation `C`, so a plain string comparison here
 * is byte-for-byte what Postgres does.
 *
 * `title` is the one that cannot be exactly reproduced: Postgres orders text under the database's
 * collation and this orders it under the browser's. They agree on ASCII and can differ on accents and
 * case in a locale-dependent way. That is acceptable because nothing pages across the two any more —
 * the copy is the only source, so an order need only be stable and sensible, not identical to a
 * server's — and it is worth knowing rather than discovering.
 */
const collator = new Intl.Collator(undefined, { sensitivity: "variant" });

function compareBy(sort: ChildrenSort, left: Container, right: Container): number {
    switch (sort) {
        case "title":
            return collator.compare(displayedTitle(left), displayedTitle(right));
        case "updated":
            return left.updatedAt < right.updatedAt ? -1 : left.updatedAt > right.updatedAt ? 1 : 0;
        case "created":
            return left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0;
        case "tree":
            return left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0;
    }
}

/** The server's `ilike '%…%'`, with the wildcards a search box's text is not allowed to mean. */
function titleMatches(container: Container, query: string): boolean {
    return displayedTitle(container).toLocaleLowerCase().includes(query.toLocaleLowerCase());
}

/**
 * One page of a level, answered from the copy in the shape `GET /api/containers/:id/children` answers.
 *
 * **The same filter, order and keyset the server applies** (`ContainerService.children`), over the
 * rows this window holds rather than over the table — which is the whole of ADR 0141 applied to the
 * one listing the sidebar is not: the directory view in the pane, and the `children` call every
 * plugin is handed.
 *
 * The ACL step has no counterpart here and needs none: the copy is what this account may read, so a
 * child that would have been filtered out is a child that never arrived. The server's
 * `matchedWithinReach` — which drops a link from a *search* when its target is out of reach — falls
 * out for the same reason: such a link's displayed title is empty here, and an empty title matches no
 * query anybody typed.
 */
export async function listChildrenPage(
    parentId: string,
    options: {
        after?: string | undefined;
        limit?: number | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
    } = {}
): Promise<ContainerPage> {
    // A level is only knowably empty once the copy is level; before that this would answer "nothing
    // in here" for a folder whose rows are still arriving.
    await copySettled();

    const sort = options.sort ?? "tree";
    const ascending = (options.dir ?? "asc") === "asc";
    const limit = options.limit ?? 500;
    const ids = childIds.get(parentId) ?? [];

    /*
     * **The default order is the index's own order, so it is a slice and not a sort.**
     *
     * `childIds` is kept in `compareSiblings` order by `rebuild` — the fractional index, ties broken
     * by id — which is precisely the tree keyset the server pages by. The first version of this
     * resolved every row of the level, filtered, and sorted them again on every call; a caller paging
     * through a room — `Conversation.readMessages` asks up to twelve times — paid twelve copies and
     * twelve sorts of the whole level to read it once. Only a chosen order or a typed filter needs the
     * general path, and those are a click and a keystroke rather than every open.
     */
    let ordered: readonly string[];
    if (sort === "tree" && !options.query) {
        ordered = ascending ? ids : [...ids].reverse();
    } else {
        const all = resolve(ids).filter((child) => !options.query || titleMatches(child, options.query));
        all.sort((left, right) => {
            const by = compareBy(sort, left, right);
            // The tie-break is the id in the same direction, because that is the second half of the
            // server's keyset comparison: two rows called the same thing must page in the order the
            // cursor assumes they are in.
            const decided = by !== 0 ? by : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
            return ascending ? decided : -decided;
        });
        ordered = all.map((child) => child.id);
    }

    let start = 0;
    if (options.after !== undefined) {
        const at = ordered.indexOf(options.after);
        if (at === -1) {
            // The row the caller paged from is not in this level any more — moved, or deleted while
            // the walk was running. Ending the walk is the honest answer; starting it again from the
            // top would hand the caller the first page a second time and look like progress.
            return { items: [], nextCursor: null };
        }
        start = at + 1;
    }

    const pageIds = ordered.slice(start, start + limit);
    return {
        items: resolve(pageIds),
        nextCursor: ordered.length > start + limit ? (pageIds[pageIds.length - 1] ?? null) : null
    };
}

/**
 * Resolves once the copy has said everything it is going to say.
/**
 * Resolves once the copy has said everything it is going to say.
 *
 * **Absence is only an answer once the copy is level.** Every read below concludes "there is no such
 * container for this reader" from a map that fills asynchronously, and the things that ask earliest
 * are the ones that ask at startup: a restored tab, a deep link, the route the shell boots on. Before
 * this, those raced the first batch and lost — a tab whose container was still arriving was reported
 * as unavailable, and `openContainer` went as far as dropping it from the shortlist for it.
 *
 * Settles rather than succeeds. A socket that has closed is not going to level the copy, and a caller
 * left waiting on one would hang instead of being told the truth about what this window holds.
 */
/**
 * A container, once it arrives — or nothing, once the copy says it never will.
 *
 * **This is the difference between waiting for a row and waiting for a workspace.** Absence is still
 * only an answer at `complete`, which is what the earlier version of this got right; what it got
 * wrong was making the *present* case wait for that too. A tab restoring at startup asked for one
 * container and then sat through the entire copy, when the row it wanted was very often in the first
 * frame — and is now in the first frame by construction, because {@link requestCopy} says so.
 */
function awaitContainer(id: string): Promise<Container | undefined> {
    const known = containersById.get(id);
    if (known) {
        return Promise.resolve(known);
    }
    if (copyComplete.value || connection.state.value === "closed") {
        return Promise.resolve(undefined);
    }
    wanted.add(id);
    if (!copyWanted) {
        requestCopy();
    }
    return new Promise<Container | undefined>((resolve) => {
        // Checked above rather than by `immediate`, which runs its callback during the `watch` call —
        // before the handle it wants to close over has been assigned.
        const stop = watch([() => containersById.get(id), copyComplete, connection.state], ([row, complete, state]) => {
            if (row) {
                stop();
                resolve(row as Container);
            } else if (complete || state === "closed") {
                stop();
                resolve(undefined);
            }
        });
    });
}

function copySettled(): Promise<void> {
    if (copyComplete.value) {
        return Promise.resolve();
    }
    if (connection.state.value === "closed") {
        return Promise.resolve();
    }
    if (!copyWanted) {
        // Nobody has asked yet. A tab can be restored before the sidebar is mounted, and the read
        // that restores it is a perfectly good reason to start the copy.
        requestCopy();
    }
    return new Promise<void>((resolve) => {
        // Checked before the watcher rather than by `immediate`, which runs its callback *during*
        // the `watch` call — before the handle it wants to close over has been assigned.
        const stop = watch([copyComplete, connection.state], ([complete, state]) => {
            if (complete || state === "closed") {
                stop();
                resolve();
            }
        });
    });
}

/**
 * Starts the copy, and resolves once there is a tree to draw.
 *
 * Named for what it did — the sidebar and the picker both call it on mount — and it no longer
 * fetches anything: what it waits for is the first batch carrying this account's own root. The rest
 * of the tree keeps arriving behind it.
 */
export async function loadRoots(): Promise<void> {
    if (rootsLoaded.value || rootsLoading.value) {
        return;
    }
    if (connection.scope.value !== undefined) {
        // Nothing to wait for: a scoped shell draws no tree, and asking would be refused.
        return;
    }
    rootsLoading.value = true;
    outOfReach.clear();
    requestCopy();
    try {
        await new Promise<void>((resolve, reject) => {
            if (rootsLoaded.value) {
                resolve();
                return;
            }
            // Not `immediate`: it runs the callback during the `watch` call, before `stop` exists.
            const stop = watch([rootsLoaded, connection.state], ([loaded, state]) => {
                if (loaded) {
                    stop();
                    resolve();
                } else if (state === "closed") {
                    stop();
                    reject(new Error("Cannot reach the server"));
                }
            });
        });
    } catch (error) {
        report("Could not load the container tree", error);
    } finally {
        rootsLoading.value = false;
    }
}

/**
 * There is no level left to fetch.
 *
 * Kept as a name because two views call it on expanding a row — the sidebar and the container picker
 * — and what they mean by it, "make sure this level is there", is now answered by the copy. Expanding
 * is drawing, and this is the seam where a request used to be.
 */
export function ensureChildren(_parentId: string): Promise<void> {
    return Promise.resolve();
}

/**
 * Puts a batch of pushed rows into the tree (ADR 0137, 0141).
 *
 * **Every row is held**, which is the change: this used to drop anything whose level nobody had
 * expanded, on the reasoning that a pushed row for a closed folder has no business loading it. That
 * is right when the map is a cache of what has been looked at and wrong when it is the model — and
 * the model is what lets every read below be a lookup.
 *
 * Levels are re-sorted once per batch rather than once per row. A first copy is ten thousand rows in
 * batches of a thousand, and sorting each level on every insertion made that quadratic in the size of
 * the biggest folder.
 */
function applyPushed(batch: SyncContainers): void {
    /** What each level gained in this batch, so each is put in order exactly once. */
    const gained = new Map<string | null, string[]>();
    for (const row of batch.rows) {
        // Truthiness, not `!== null`: a row is in the trash when it says so, and a field an older
        // server did not send is not a deletion.
        if (row.deletedAt) {
            if (containersById.has(row.id)) {
                forget(row.id);
            }
            continue;
        }
        const previous = containersById.get(row.id);
        const previousParentId = previous?.parentId ?? null;
        if (previous && previousParentId !== row.parentId) {
            // Order is preserved by taking one id out, so the old level needs no rebuild.
            unlink(row.id, previousParentId);
        }
        cache(row);
        // `cache` refuses a deleted row and this one is live, so it is in the map; all that is left
        // is where it sits. A row already in its level is still noted: a rename can move it.
        if (containersById.has(row.id)) {
            const list = gained.get(row.parentId);
            if (list) {
                list.push(row.id);
            } else {
                gained.set(row.parentId, [row.id]);
            }
        }
    }
    // `?? []` for the same reason `deletedAt` is read for truthiness: a field an older server did not
    // send is not a statement, and this one is a hint rather than something to fail over.
    for (const edge of batch.references ?? []) {
        const held = embeds.get(edge.sourceContainerId);
        if (!held) {
            embeds.set(edge.sourceContainerId, [edge.targetContainerId]);
        } else if (!held.includes(edge.targetContainerId)) {
            held.push(edge.targetContainerId);
        }
    }
    for (const id of batch.removed) {
        // Not permission-filtered by the server, because there is no row left to check one against
        // (ADR 0125). A window acts on the ids it holds and ignores the rest.
        if (containersById.has(id)) {
            forget(id);
        }
    }
    for (const [parentId, ids] of gained) {
        rebuild(parentId, ids);
    }
    // Never backwards. A frame answering `want` carries the watermark this window already had
    // (ADR 0141), and a batch that arrives out of order must not undo progress either.
    watermark.value = Math.max(watermark.value, batch.watermark);
    if (rootIds.value.length > 0) {
        rootsLoaded.value = true;
    }
    if (batch.complete) {
        copyInFlight = false;
        copyComplete.value = true;
        // And now every level is knowable, including the ones that turned out to hold nothing.
        rootsLoaded.value = true;
    }
}

/**
 * Rebuilds one level out of the rows the map holds, in the order a listing would have returned them.
 *
 * `null` is the roots, which are not a level like the others: this account's own root is drawn as the
 * surface everything sits on rather than as a row, so it goes first and the roots other people have
 * shared follow it. That order used to come from `GET /api/containers/roots` and could not be
 * reconstructed here, which is why a pushed root was ignored; with the whole set in hand it can.
 */
function rebuild(parentId: string | null, added: readonly string[] = []): void {
    /*
     * **From the level's own index, never from a scan of the map.**
     *
     * The first version of this walked every container held to find the ones under `parentId` —
     * O(n) per call, called once per parent a frame touched. A first copy of ten thousand rows in
     * fifty-one frames touched a few dozen parents per frame, so applying it was on the order of a
     * million comparisons a frame and 680 ms of main-thread stalls in pieces of up to 150 ms, all
     * while the sidebar was trying to draw the rows as they landed. A level's index already names
     * everything in it; what a frame adds is appended and the level is sorted once. `resolve` drops
     * anything no longer held and the filter drops anything that has since moved, so the index stays
     * self-correcting without ever reading past its own level.
     */
    const known = parentId === null ? rootIds.value : (childIds.get(parentId) ?? []);
    const ids = added.length === 0 ? known : [...new Set([...known, ...added])];
    const owned = resolve(ids).filter((container) => container.parentId === parentId);
    owned.sort(compareSiblings);
    if (parentId === null) {
        const home = owned.find((root) => root.ownerId === currentUser.value?.id);
        rootIds.value = [
            ...(home ? [home.id] : []),
            ...owned.filter((root) => root.id !== home?.id).map((root) => root.id)
        ];
        return;
    }
    if (owned.length === 0) {
        childIds.delete(parentId);
        return;
    }
    childIds.set(
        parentId,
        owned.map((container) => container.id)
    );
}

/**
 * Empties the copy.
 *
 * **A copy belongs to an account**, and one tab can hold two in a row: signing out and back in as
 * somebody else leaves every row the first account could read sitting in a map the second one now
 * reads out of. That was survivable while the map was a cache behind a fetch — the next listing
 * corrected it — and is not survivable now that it *is* the answer.
 *
 * Watched rather than called from `logout`, because `state/auth.ts` is upstream of this module and
 * importing back into it would close a cycle.
 */
export function resetCopy(): void {
    containersById.clear();
    childIds.clear();
    rootIds.value = [];
    expanded.clear();
    outOfReach.clear();
    embeds.clear();
    watermark.value = 0;
    copyComplete.value = false;
    rootsLoaded.value = false;
    copyWanted = false;
    copyInFlight = false;
    connectedOnce = false;
}

watch(currentUser, (now, before) => {
    if (before && now?.id !== before.id) {
        resetCopy();
    }
});

/** Takes one id out of the level it was in, without touching the row itself. */
function unlink(id: string, parentId: string | null): void {
    if (parentId === null) {
        rootIds.value = rootIds.value.filter((rootId) => rootId !== id);
        return;
    }
    const siblings = childIds.get(parentId);
    if (siblings) {
        childIds.set(
            parentId,
            siblings.filter((siblingId) => siblingId !== id)
        );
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
export function toggleExpanded(id: string): void {
    if (expanded.has(id)) {
        expanded.delete(id);
        return;
    }
    expanded.add(id);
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
            toggleExpanded(key);
        }
    }
}

/**
 * Returns a container, over HTTP only when this window has no copy to read it out of.
 *
 * **Ordinarily this does not ask anybody anything** (ADR 0141): the copy carries every container this
 * account may read, so a container the copy does not carry is one that does not exist for this reader
 * — deleted, or never shared — and that is a statement the client can now make on its own. The throw
 * is what plugins and capability calls have always been given for a container they may not touch, and
 * `ContainerHost` is written against it.
 *
 * It waits for the copy to be level before saying so, because "not in the map" and "not in the map
 * yet" are the same shape and only one of them is an answer.
 *
 * The exception is the **export shell**, whose socket is scoped to one container by a render token
 * and is refused a copy outright (ADR 0006). It reads that one container the old way, and it is the
 * only reader in the product that still does.
 */
export async function ensureContainer(id: string): Promise<Container> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    if (connection.scope.value === undefined) {
        const arrived = await awaitContainer(id);
        if (arrived) {
            return arrived;
        }
        throw new Error("That container is not available");
    }
    const fetched = await api.getContainer(id);
    /*
     * A deleted row is **readable** on purpose (see `cache`), and it is not a container anybody can
     * be handed: `cache` refuses to store it, so returning it here produced callers holding something
     * the rest of the shell denies all knowledge of.
     */
    if (fetched.deletedAt) {
        throw new Error("That container has been deleted");
    }
    cache(fetched);
    return fetched;
}

/**
 * A container, or nothing.
 *
 * The distinction this used to carry — ask through the batch route so that "not yours" arrives as an
 * absence rather than as a 404 in the console — has been dissolved rather than kept: there is no
 * request, so there is no status, so absence is the only shape an answer can take. The three callers
 * that went the long way round to avoid an error status have nothing left to avoid, and the comment
 * that used to stand here explaining the workaround has been deleted along with it.
 */
export async function findContainer(id: string): Promise<Container | undefined> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    if (connection.scope.value === undefined) {
        return await awaitContainer(id);
    }
    try {
        return await ensureContainer(id);
    } catch (error) {
        logger.debug("could not look up a container", id, error);
        return undefined;
    }
}

/**
 * Settles once absence would be an *answer*: the copy is level, whatever the socket went through
 * on the way.
 *
 * {@link copySettled} gives up when the socket is `closed`, which is right for a caller that must not
 * hang — and wrong for one that draws what it is told, because `closed` is not only signing out. A
 * reconnect whose token refresh failed on a dead network lands there too, and `reconnectNow` brings
 * it back. A copy that never levelled says nothing about what it does not carry.
 */
function copyAnswers(): Promise<void> {
    if (copyComplete.value) {
        return Promise.resolve();
    }
    if (!copyWanted) {
        requestCopy();
    }
    return new Promise<void>((resolve) => {
        const stop = watch(copyComplete, (complete) => {
            if (complete) {
                stop();
                resolve();
            }
        });
    });
}

/**
 * Whether an embed has anything to draw: `true`, `false` — or it throws, when nobody could say.
 *
 * `findContainer` is an answer for callers that must be given one now: it settles to nothing once the
 * socket closes, and swallows a failed read in the export shell. An embed's state is read by hosts
 * that *act* on "unavailable" — an invitation falls back to its `.ics`, an event card closes itself —
 * so it may only be said of a container that is really not there for this reader. This waits for a
 * copy that is going to level, and lets a failure that is not a refusal through.
 */
export async function containerAvailable(id: string): Promise<boolean> {
    if (containersById.has(id)) {
        return true;
    }
    if (connection.scope.value !== undefined) {
        try {
            await ensureContainer(id);
            return true;
        } catch (error) {
            // A refusal, or `ensureContainer`'s own "deleted": both are answers. Anything else — the
            // network, a 500, a timeout — is not one.
            const refused =
                error instanceof ApiRequestError
                    ? error.status === 404 || error.status === 403
                    : error instanceof Error && /deleted/.test(error.message);
            if (refused) {
                return false;
            }
            throw error;
        }
    }
    if (!copyComplete.value) {
        // Named, so the server sends this row ahead of the scan — the same as `awaitContainer`.
        wanted.add(id);
        const arrived = new Promise<void>((resolve) => {
            const stop = watch(
                () => containersById.has(id),
                (row) => {
                    if (row) {
                        stop();
                        resolve();
                    }
                }
            );
            void copyAnswers().then(() => {
                stop();
                resolve();
            });
        });
        await arrived;
    }
    return containersById.has(id);
}

/** Whether a container is one this reader has: still being decided, yes, or no. */
export type ContainerPresence = "loading" | "present" | "absent";

/**
 * {@link findContainer}'s answer, kept live for as long as something is drawing it.
 *
 * **Absence is an answer, and it is not a permanent one.** Everything that asks about a container
 * asked once, on mount, and rendered whatever came back for ever — which was right while a read was a
 * request, because a request that 404s has been refused and asking again would be refused again. It
 * is wrong now that the answer comes from the copy: a row that is not in it *yet* is indistinguishable
 * from one that never will be, and the shell tells the two apart only by waiting for
 * {@link copyComplete} — which does nothing for a container created after the copy went level.
 *
 * Two windows of the same account are where that shows. One of them runs `/table`: the container is
 * created, its embed is written into the document in the same keystroke, and the two travel to the
 * other window by different roads — the text on the document's own sync, the row on the change feed,
 * which answers in bursts. The text arrives first often enough to matter, the card asks about a
 * container the copy has not been told about, and *"This is not shared with you"* is the last thing
 * that window ever says about it. Reloading fixed it, which is the tell.
 *
 * So this is a lookup with the map's reactivity left switched on: present the moment the row lands,
 * absent when the copy is level without it, and back to absent if it is deleted while on screen.
 * There is no polling and nothing re-asks — the frame that carries the row is the same frame the
 * sidebar draws from.
 *
 * **Call it in `setup()`**, like any composable: the watcher belongs to the calling component's scope
 * and is stopped when that unmounts.
 */
export function containerPresence(id: MaybeRefOrGetter<string>): Readonly<Ref<ContainerPresence>> {
    const presence = ref<ContainerPresence>("loading");
    /** The id an export shell's one fetch was made for; see below. */
    let asked: string | undefined;

    watch(
        [() => toValue(id), () => containersById.get(toValue(id)), copyComplete, connection.state],
        ([target, row, complete, socket]) => {
            if (row) {
                presence.value = "present";
                return;
            }
            if (connection.scope.value !== undefined) {
                // The export shell holds one container and no copy (ADR 0006), so the map cannot
                // answer for it and there is no feed to change its mind: ask once per id, and let
                // that answer stand. A hit caches the row, which comes back through this watcher.
                if (asked !== target) {
                    asked = target;
                    presence.value = "loading";
                    void findContainer(target).then((found) => {
                        if (asked === target && !found) {
                            presence.value = "absent";
                        }
                    });
                }
                return;
            }
            if (!copyWanted) {
                // Nobody in this window has asked for the copy yet. An embed can be the first read
                // there is — the same reason `awaitContainer` starts one, and the id is named so the
                // server sends that row ahead of the scan.
                wanted.add(target);
                requestCopy();
            }
            presence.value = complete || socket === "closed" ? "absent" : "loading";
        },
        { immediate: true }
    );

    return presence;
}

/**
 * The same question about many containers, answered the way {@link findContainer} answers one.
 *
 * Ids the copy does not carry are left out rather than looked up: with the whole readable set in
 * hand, "missing" already means "not this reader's". The batch route this replaced existed precisely
 * to turn that into an absence rather than a 404, which is a problem the copy does not have.
 */
export async function findContainers(ids: readonly string[]): Promise<Map<string, Container>> {
    const answer = resolveContainers(ids);
    if (answer.size === ids.length) {
        return answer;
    }
    if (connection.scope.value !== undefined) {
        // The export shell, which holds one container and no copy. One at a time is fine: there is
        // only ever one it may have.
        for (const id of ids) {
            if (!answer.has(id)) {
                const found = await findContainer(id);
                if (found) {
                    answer.set(id, found);
                }
            }
        }
        return answer;
    }
    // `copyAnswers` and not `copySettled`: this is `ContainerApi.many`, and a plugin takes an id left
    // out of the map as "not yours" (`maybeContainer`). A socket that closed before the copy levelled
    // has not said that about anything.
    await copyAnswers();
    return resolveContainers(ids);
}

/**
 * Where a container sits, from the root down to its parent — the answer to "where is this thing?"
 * for something the user is looking at somewhere other than where it lives.
 *
 * A walk in memory, and no requests at all (ADR 0141). This used to be a request per level, awaited
 * one after another, so a breadcrumb four deep was four sequential round trips before it could draw
 * anything — the single worst case of the read path this replaced, because it is on the path of
 * opening a tab.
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
        place(created);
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
        place(created);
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
        place(created);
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
        place(created);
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
        place(moved, previousParentId);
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
        // A restore bumps `rev`, so the row is on its way over the socket as an ordinary change
        // (ADR 0136). Placed here as well so the row is back the moment the menu closes.
        place(restored);
    } catch (error) {
        report("Could not restore that container", error);
    }
}

// --- reconciliation ---------------------------------------------------------------------------------

/**
 * Puts a row this window has just been handed into the level it belongs to.
 *
 * The four structural writes answer with the authoritative row — sort key and all — so the position
 * it should take is already known here, and re-listing the level would be asking a question this
 * window can answer. It is the same rebuild the push uses, which is the point: one placement rule,
 * whether a row arrived because this window asked for it or because somebody else changed it.
 *
 * The push delivers the same row a moment later, and that is not a duplicate: both are upserts keyed
 * by id. Doing it here as well is what keeps the sidebar in step with the gesture rather than with
 * the round trip.
 */
function place(row: Container, previousParentId: string | null = null): void {
    if (previousParentId !== null && previousParentId !== row.parentId) {
        unlink(row.id, previousParentId);
    }
    cache(row);
    if (containersById.has(row.id)) {
        rebuild(row.parentId, [row.id]);
    }
}

/**
 * The same placement, for a write a **plugin** made (ADR 0135).
 *
 * Every write the shell makes for itself already does this — `create`, `move`, `rename`, `restore`
 * above — and the object handed to plugins did not: it posted, returned the row to the caller, and
 * left the copy to hear about it over the socket. That was invisible for as long as absence merely
 * meant "not fetched yet", and it stopped being invisible with ADR 0141, which made **absence an
 * answer**: `findContainer` now reads the copy and, once the copy is level, says *no such container*
 * rather than asking. So a plugin that created a container and immediately drew it was told the
 * container was not theirs.
 *
 * That is not a hypothetical. `/table` in a document creates a `table` child and writes an embed for
 * it into the same keystroke's text; the card mounted, asked, and rendered the placeholder an embed
 * shows for a container the reader may not see — "This is not shared with you", about a container the
 * reader had made a frame earlier. Twelve tests in `documents.spec.ts` are that one gap.
 *
 * The frame still arrives a moment later and is still applied: both are upserts keyed by id, which is
 * the property the comment above depends on too.
 */
export function placeWritten(row: Container, previousParentId: string | null = null): void {
    place(row, previousParentId);
}

connection.on((message) => {
    if (message.channel === "sync" && message.type === "containers") {
        applyPushed(message);
    }
});

/**
 * A reconnect means every change frame in between was missed, and the copy says by how much.
 *
 * One frame, carrying the watermark this window last applied, and the server decides whether that is
 * a question for the feed or for the scan. What this replaced was a reload of every open level plus a
 * batch read of every orphan the window held — a burst sent at the exact moment the connection is
 * fresh, its capacity unknown, and the frames the socket is about to replay already queued behind it.
 *
 * `copyWanted` rather than `rootsLoaded`: a window that asked and had not finished when the socket
 * dropped still has to ask again, and it is the asking that says so.
 */
let connectedOnce = false;

watch(connection.state, (state, previous) => {
    if (state !== "open" || previous === "open") {
        return;
    }
    /*
     * **The first `open` is not a reconnect**, and treating it as one was a second full copy on every
     * page load. A read that starts before the socket is up queues its frame and sets `copyWanted`,
     * and this watcher then fired on the very transition that frame was waiting for — so the guard
     * below has to be "have we been open before", not "has anybody asked".
     */
    const reconnected = connectedOnce;
    connectedOnce = true;
    if (!reconnected || !copyWanted) {
        return;
    }
    // Whatever was outstanding died with the socket, so this is a fresh ask rather than a duplicate.
    copyInFlight = false;
    requestCopy();
});

// --- internals --------------------------------------------------------------------------------------

/**
 * Rows for ids, **in the order they were given**.
 *
 * Not re-sorted: both indexes are kept in order by {@link rebuild}, which is the one place a level's
 * order is decided. Sorting again here would be work per read for an answer that cannot change — and
 * it would be wrong for the roots, whose order is not `compareSiblings` at all: the private root
 * leads, whatever it is called.
 */
function resolve(ids: readonly string[]): Container[] {
    const items: Container[] = [];
    for (const id of ids) {
        const container = containersById.get(id);
        if (container) {
            items.push(container);
        }
    }
    return items;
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
    if (existing?.hasChildren && !container.hasChildren && !copyComplete.value) {
        containersById.set(container.id, { ...container, hasChildren: true });
        return;
    }
    containersById.set(container.id, container);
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
    /*
     * An offline failure gets the words the app wrote for it, and the line about whether waiting
     * helps (`describeFailure`). Everything else keeps the platform's own message. Before the
     * envelope was fixed both arrived here as `Request failed with 503`, so a toast reporting a
     * container that would not load said the same thing whether the copy was mid-pass, whether the
     * route needs the server, or whether something was actually broken.
     */
    const offline = describeFailure(error);
    if (offline) {
        toast.error(offline.headline, offline.detail ? { description: offline.detail } : undefined);
        return;
    }
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
