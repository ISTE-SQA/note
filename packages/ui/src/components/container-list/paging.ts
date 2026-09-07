import type { ChildrenSort, Container, SortDirection } from "@note/protocol";
import { computed, ref, shallowReactive, watch, type ComputedRef, type Ref } from "vue";

/** One page of a level, as the caller's own door to the platform answers it. */
export interface ChildPage {
    items: Container[];
    /** Where the next page starts, or `undefined` when this was the last one. */
    next: string | undefined;
}

export interface PagedChildren {
    /**
     * The rows to draw, with every link standing in for what it points at — see `resolveLinks`. The
     * `id` stays the link's own, so opening a row opens the row that was clicked.
     */
    items: ComputedRef<Container[]>;
    /**
     * Applies rows the server pushed, and returns the ones this listing could not place (ADR 0137).
     *
     * A row already on screen is corrected in place; one that is deleted, removed, or no longer
     * `belongs` leaves. A row that is new to the level is **returned rather than inserted**, because
     * where it belongs in a paged, sorted, possibly filtered listing is a question only the server's
     * own listing can answer. The caller reloads if it cares.
     */
    absorb: (
        batch: { rows: readonly Container[]; removed: readonly string[] },
        belongs: (row: Container) => boolean
    ) => Container[];
    status: Ref<"loading" | "ready" | "failed">;
    /** The search box's text. Writing it reloads the level from the server, debounced. */
    query: Ref<string>;
    /**
     * Which order the level is asked for in, and which way round. Writing either reloads at once —
     * unlike {@link query} there is nothing to debounce, because it is a click rather than typing.
     */
    sort: Ref<ChildrenSort>;
    direction: Ref<SortDirection>;
    /** A page is in flight. */
    busy: Ref<boolean>;
    hasMore: Ref<boolean>;
    /** Takes the next page, if there is one. Safe to call repeatedly. */
    loadMore: () => Promise<void>;
    /** Takes every remaining page, one at a time. For a listing with no window to fill. */
    loadRest: () => Promise<void>;
    /** Starts again from the first page, keeping however many pages were already on screen. */
    reload: () => Promise<void>;
    dispose: () => void;
}

/**
 * The paging state machine behind a listing, shared for the same reason {@link ContainerList} is.
 *
 * The *fetch* is the caller's: the shell reaches the platform through its own client and a plugin
 * through `ctx.containers`, and neither may become the other. Everything that surrounds it — how many
 * pages are in hand, what a search does to them, what a change event should reload — is identical in
 * both, and was the half where the two copies would have drifted, because it is the half with the
 * awkward cases in it.
 *
 * **Searching is a reload, not a filter.** A new query throws away the pages in hand and asks the
 * server again from the first one. Filtering what had been fetched would search however far somebody
 * happened to have scrolled — which is not a smaller answer, it is a wrong one, and it looks exactly
 * like a right one.
 */
export function usePagedChildren(
    fetchPage: (options: {
        after?: string | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
    }) => Promise<ChildPage>,
    options: {
        debounceMs?: number;
        onError?: (error: unknown) => void;
        /**
         * The containers behind a page's links, for drawing them as what they point at.
         *
         * A `link` is a second name for something that lives elsewhere (§2.3), and the sidebar has
         * always drawn one as its target — `subject = target ?? container` — with a small chain badge
         * to say that is what it is. A listing that drew the link itself instead would fill a wiki
         * category, which is made of nothing but links, with four identical rows saying "link".
         *
         * Optional because a caller with no links to draw should not have to say so. Ids that come
         * back missing are ones this reader may not follow, and those rows keep the little they have.
         */
        resolveLinks?: (ids: readonly string[]) => Promise<Map<string, Container>>;
    } = {}
): PagedChildren {
    const debounceMs = options.debounceMs ?? 200;

    const rows = ref<Container[]>([]) as Ref<Container[]>;
    /** Link target id → the container, once fetched. Shared across pages: a target repeats. */
    const targets = shallowReactive(new Map<string, Container>());
    const status = ref<"loading" | "ready" | "failed">("loading");
    const query = ref("");
    const sort = ref<ChildrenSort>("tree");
    const direction = ref<SortDirection>("asc");
    const busy = ref(false);
    const cursor = ref<string | undefined>(undefined);
    const hasMore = ref(false);

    /** How many pages are in hand, so a reload after a change restores what was on screen. */
    let pagesTaken = 0;
    /**
     * Which load is the current one. A slow first page for "bar" must not overwrite the rows for
     * "barn" typed while it was in flight — the answer arrives looking perfectly valid, and is for a
     * question nobody is asking any more.
     */
    let generation = 0;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    /** Fetches the targets of any links in a page that are not already known. */
    async function follow(page: readonly Container[]): Promise<void> {
        if (!options.resolveLinks) {
            return;
        }
        const wanted = [...new Set(page.map((row) => row.linkTo).filter((id): id is string => id !== null))].filter(
            (id) => !targets.has(id)
        );
        if (wanted.length === 0) {
            return;
        }
        try {
            for (const [id, container] of await options.resolveLinks(wanted)) {
                targets.set(id, container);
            }
        } catch (error) {
            // A row drawn as a bare link is a worse row, not a broken one.
            options.onError?.(error);
        }
    }

    /**
     * What a link points at, wearing the link's own id.
     *
     * The id has to stay the link's: it is what was clicked, what the tree knows the row by, and what
     * `open` must be given. Everything on the screen — title, type, icon — is the target's, which is
     * what the sidebar has always drawn and therefore what "the same row" has to mean here.
     */
    const items = computed(() =>
        rows.value.map((row) => {
            const target = row.linkTo === null ? undefined : targets.get(row.linkTo);
            return target === undefined ? row : { ...target, id: row.id, parentId: row.parentId, linkTo: row.linkTo };
        })
    );

    /**
     * What to ask for, which is not simply "the query and the sort".
     *
     * **A search is not sorted.** While there is a query the level comes back in the server's own
     * order, and the listing hides its sort control to say so (`ContainerList`): the rows are an
     * answer to a question rather than a folder somebody is browsing, and re-alphabetising an answer
     * throws away the only ordering that had anything to do with what was typed. The chosen sort is
     * not forgotten — it is waiting for the box to be cleared.
     */
    function ask(after: string | undefined): {
        after?: string | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
    } {
        const searching = query.value !== "";
        return {
            after,
            query: query.value || undefined,
            sort: searching ? undefined : sort.value,
            dir: searching ? undefined : direction.value
        };
    }

    async function take(pages: number, mine: number): Promise<void> {
        const collected: Container[] = [];
        let after: string | undefined;
        let taken = 0;
        for (; taken < pages; taken += 1) {
            const page = await fetchPage(ask(after));
            if (mine !== generation || disposed) {
                return;
            }
            collected.push(...page.items);
            void follow(page.items);
            after = page.next;
            if (!after) {
                taken += 1;
                break;
            }
        }
        rows.value = collected;
        cursor.value = after;
        hasMore.value = after !== undefined;
        pagesTaken = taken;
        status.value = "ready";
    }

    async function load(pages: number): Promise<void> {
        const mine = ++generation;
        busy.value = true;
        try {
            await take(pages, mine);
        } catch (error) {
            if (mine === generation && !disposed) {
                status.value = "failed";
                options.onError?.(error);
            }
        } finally {
            if (mine === generation) {
                busy.value = false;
            }
        }
    }

    async function loadMore(): Promise<void> {
        if (busy.value || cursor.value === undefined || disposed) {
            return;
        }
        const mine = generation;
        busy.value = true;
        try {
            const page = await fetchPage(ask(cursor.value));
            if (mine !== generation || disposed) {
                return;
            }
            rows.value = [...rows.value, ...page.items];
            void follow(page.items);
            cursor.value = page.next;
            hasMore.value = page.next !== undefined;
            pagesTaken += 1;
        } catch (error) {
            options.onError?.(error);
            // Deliberately not `status = failed`: the rows already on screen are still good, and
            // replacing a listing somebody is reading with an error card because its *fourth* page
            // timed out loses more than it explains. The footer still says there is more.
        } finally {
            if (mine === generation) {
                busy.value = false;
            }
        }
    }

    async function loadRest(): Promise<void> {
        while (cursor.value !== undefined && !disposed) {
            const before = cursor.value;
            await loadMore();
            if (cursor.value === before) {
                // The page failed, or another load replaced this one. Either way, asking for the same
                // page for ever is the one option that helps nobody.
                return;
            }
        }
    }

    async function reload(): Promise<void> {
        await load(Math.max(1, pagesTaken));
    }

    watch(query, () => {
        clearTimeout(debounce);
        // The rows on screen are for the old query and are about to be wrong, but blanking them on
        // every keystroke makes the list flash. They stay until the answer arrives; `busy` is what
        // says the count cannot be trusted yet.
        debounce = setTimeout(() => {
            pagesTaken = 0;
            void load(1);
        }, debounceMs);
    });

    /**
     * A different order is a different first page, so the paging starts again.
     *
     * Undebounced, and `pagesTaken` deliberately kept: somebody who has scrolled through four pages
     * of a folder and then reverses the order is asking to see the *other* end of the same list, and
     * handing them one page of it would look like a listing that had shrunk. `load` re-takes as many
     * pages as were on screen, which is what a reload after a change event already does.
     */
    watch([sort, direction], () => {
        clearTimeout(debounce);
        void load(Math.max(1, pagesTaken));
    });

    void load(1);

    /**
     * Applies rows that arrived on their own, and says what it could not place (ADR 0137).
     *
     * A listing used to be kept current by re-fetching it whenever the server said something in it
     * had changed — the whole page in hand thrown away to learn one new title. The server sends the
     * row now, so a row this listing is already showing is corrected in place, and one that has been
     * deleted, removed, or moved out from under this level simply leaves.
     *
     * What it will **not** do is decide where a row it has never seen belongs. This listing is paged,
     * ordered by whatever was chosen and possibly narrowed by a query; a new container's position in
     * that is a question only the server's own listing can answer, and guessing it puts rows in the
     * wrong place or shows them past the end of a page nobody has fetched. Those are returned instead,
     * and the caller decides — which in practice means a debounced {@link reload}.
     *
     * `belongs` is how a generic listing asks a question about a specific level: the composable is
     * given its page fetcher rather than a parent id, so it has no opinion of its own about what is
     * in it.
     */
    function absorb(
        batch: { rows: readonly Container[]; removed: readonly string[] },
        belongs: (row: Container) => boolean
    ): Container[] {
        const held = new Map(rows.value.map((row) => [row.id, row]));
        const unplaceable: Container[] = [];
        let touched = false;

        for (const row of batch.rows) {
            // Truthiness, not `!== null`: a row is in the trash when it says so, and a field an older
            // server did not send is not a deletion.
            const gone = Boolean(row.deletedAt) || !belongs(row);
            if (held.has(row.id)) {
                if (gone) {
                    held.delete(row.id);
                } else {
                    held.set(row.id, row);
                }
                touched = true;
            } else if (!gone) {
                unplaceable.push(row);
            }
        }
        for (const id of batch.removed) {
            if (held.delete(id)) {
                touched = true;
            }
        }
        if (touched) {
            // Order is left exactly as it was. A rename can change where a row belongs in a
            // title-ordered listing, and moving it here would reorder one row against a page the
            // server sorted — the next reload is what settles that, as it always was.
            rows.value = rows.value.flatMap((row) => {
                const kept = held.get(row.id);
                return kept ? [kept] : [];
            });
        }
        return unplaceable;
    }

    return {
        items,
        absorb,
        status,
        query,
        sort,
        direction,
        busy,
        hasMore,
        loadMore,
        loadRest,
        reload,
        dispose: () => {
            disposed = true;
            generation += 1;
            clearTimeout(debounce);
        }
    };
}
