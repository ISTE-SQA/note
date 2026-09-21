import { ref, type Ref } from "vue";

/**
 * **View state**: what a view is *doing*, as opposed to what it is showing.
 *
 * A tab shows a container, and the container is the shared, durable, synchronised thing — it is in
 * Postgres, it is in a CRDT, everybody sees it. But a view of it also accumulates a second kind of
 * state that belongs to one person in one window and to nothing else: half a sentence typed into a
 * composer, which thread of a mailbox is open beside the list, how far down the page you had scrolled,
 * what you typed into a filter box. None of that is worth a row in a database and none of it is worth
 * synchronising. It is, however, worth **keeping**, and until this module existed it was kept in the
 * only place it could be — a `ref` inside the component drawing the view — which means it lived
 * exactly as long as that component did.
 *
 * That turned out to be much shorter than a person expects. Splitting a pane is the clearest case: the
 * layout tree gains a node where a leaf used to be, so the whole subtree at that position is a
 * different shape and Vue rebuilds it. The pane and its tab both keep their ids — nothing about the
 * *view* changed — but every component in it is destroyed and constructed again, and with them the
 * half-written prompt, the open mail and the scroll offset. The same happens when a tab is dragged to
 * another pane, and when a tab is pushed out of the pane's live-instance window (`EditorPane`) and
 * comes back.
 *
 * So state that belongs to the view is stored **outside** the components, keyed by the view, and the
 * components read it back when they are built again. That is the whole idea. Deliberately:
 *
 * - **In memory, never persisted.** A reload is a new session and a half-typed sentence from before it
 *   is not something to resurrect. This is about surviving a re-render, not a restart.
 * - **A `Ref`, handed back identical every time.** A component does `const text = scope.ref("draft",
 *   "")` and uses it as if it were local, because it is used exactly like one; what changes is that the
 *   next instance of that component gets the same ref rather than a new one.
 * - **Keyed by the view, not by the container.** The same document open in two panes is two views, and
 *   they scroll independently. `tab:<id>` is the key of a tab; an embed inside one is keyed under it
 *   (`tab:<id>/<containerId>`), so nesting keeps its own state and dies with the tab it is in.
 *
 * It is not a cache and it is not a store of record. Anything here can be dropped at any moment — a
 * scope for a tab that closes is dropped immediately, and the whole map is capped — so nothing may
 * treat it as the only copy of anything that matters.
 */

/** How many scopes to keep before the oldest are dropped. A backstop, not the eviction policy. */
const MAX_SCOPES = 400;

const scopes = new Map<string, Map<string, Ref<unknown>>>();

export interface ViewScope {
    readonly key: string;
    /**
     * The view's own `name`d piece of state, created on first ask and remembered afterwards.
     *
     * `initial` is used only when there is nothing stored yet, so a component that mounts a second
     * time gets what the first one left rather than the default it asked for.
     */
    ref<T>(name: string, initial: T): Ref<T>;
}

/**
 * The scope for a view key, created on demand.
 *
 * **The scope holds on to the state it first found**, rather than looking the key up on every ask.
 * A tab that follows a link keeps its id and so its key (`state/tab-history.ts`), and the state of
 * the page it leaves is set aside with the history entry, to be put back when the reader comes back.
 * The instance being replaced is still alive for a moment after that — its dispose hooks run when
 * the next one mounts — and whatever it writes then has to land in the state that was set aside,
 * not in the fresh state the next page is about to read.
 */
export function viewScope(key: string): ViewScope {
    let held: Map<string, Ref<unknown>> | undefined;
    return {
        key,
        ref<T>(name: string, initial: T): Ref<T> {
            let entries = held ?? scopes.get(key);
            if (!entries) {
                entries = new Map();
                scopes.set(key, entries);
                evict();
            }
            held = entries;
            const existing = entries.get(name);
            if (existing) {
                return existing as Ref<T>;
            }
            const created = ref(initial) as Ref<unknown>;
            entries.set(name, created);
            return created as Ref<T>;
        }
    };
}

/**
 * A scope with nowhere to live: the same interface, backed by nothing shared.
 *
 * For a view that has no identity in the layout — an export rendering a container to HTML, a
 * screenshot — where "remember this between mounts" is meaningless and the alternative would be
 * every caller checking whether it has a key.
 */
export function detachedViewScope(): ViewScope {
    const entries = new Map<string, Ref<unknown>>();
    return {
        key: "",
        ref<T>(name: string, initial: T): Ref<T> {
            const existing = entries.get(name);
            if (existing) {
                return existing as Ref<T>;
            }
            const created = ref(initial) as Ref<unknown>;
            entries.set(name, created);
            return created as Ref<T>;
        }
    };
}

/** The key of a tab's own view, and the prefix everything nested inside it is keyed under. */
export function tabViewKey(tabId: string): string {
    return `tab:${tabId}`;
}

/**
 * The key of something a **pane** shows without a tab of its own — the start page of an empty pane,
 * which is a view like any other and has a search box people type into.
 */
export function paneViewKey(paneId: string): string {
    return `pane:${paneId}`;
}

/** The key of a container embedded inside another view — a mail thread in a folder's reading pane. */
export function nestedViewKey(hostKey: string, containerId: string): string {
    return `${hostKey}/${containerId}`;
}

/** The `tab:`/`pane:` root a key hangs off, or undefined for a scope that belongs to neither. */
function rootOf(key: string): string {
    return key.split("/")[0] ?? "";
}

/**
 * Drops everything belonging to a tab or pane that is no longer open.
 *
 * Called by the layout store after any mutation, with every id it still has — in *every* group, not
 * just the visible one, because a group is switched away from far more often than it is closed and
 * coming back to it should be coming back to it.
 */
export function retainViews(live: ReadonlySet<string>): void {
    for (const key of [...scopes.keys()]) {
        const root = rootOf(key);
        if ((root.startsWith("tab:") || root.startsWith("pane:")) && !live.has(root)) {
            scopes.delete(key);
        }
    }
}

/** What {@link detachViews} set aside: every scope under one root, by its full key. */
export type DetachedViews = Map<string, Map<string, Ref<unknown>>>;

/**
 * Takes a view's state out of the store — its own and everything nested under it — and hands it back.
 *
 * For a tab that is about to show something else under the same key: what it held belongs to the page
 * it is leaving, and the next page must start from nothing. {@link attachViews} puts it back.
 */
export function detachViews(root: string): DetachedViews {
    const taken: DetachedViews = new Map();
    for (const [key, entries] of [...scopes]) {
        if (rootOf(key) === root) {
            taken.set(key, entries);
            scopes.delete(key);
        }
    }
    return taken;
}

/** Puts back what {@link detachViews} took, replacing whatever the root holds now. */
export function attachViews(root: string, saved: DetachedViews): void {
    detachViews(root);
    for (const [key, entries] of saved) {
        scopes.set(key, entries);
    }
    evict();
}

/**
 * The backstop. `Map` iterates in insertion order, so the oldest scopes go first — which is a crude
 * policy, and is meant to be: reaching it at all means something is creating keys that never close,
 * and the right fix for that is to stop, not to evict more cleverly.
 */
function evict(): void {
    while (scopes.size > MAX_SCOPES) {
        const oldest = scopes.keys().next();
        if (oldest.done) {
            return;
        }
        scopes.delete(oldest.value);
    }
}

/** For tests, and for anything that wants to assert this does not grow without bound. */
export function viewScopeCount(): number {
    return scopes.size;
}
