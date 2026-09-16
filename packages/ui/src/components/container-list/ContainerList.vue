<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Link2 } from "@lucide/vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { RelativeTime } from "@note/ui/time";
import ListSearch from "./ListSearch.vue";
import ListSort from "./ListSort.vue";
import { visibleRange } from "./window.js";
import { shownCreatedAt, shownUpdatedAt } from "@note/protocol";
import type { ChildrenSort, Container, SortDirection } from "@note/protocol";
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";

/**
 * A level of the tree, drawn as a list you can search and scroll to the end of.
 *
 * **One component, because there is one answer to "what is in here".** A directory's listing and the
 * one the platform draws for a structural container whose plugin has no view of its own are the same
 * question asked of different types; they were going to be two implementations of the same screen,
 * and the second would have started out looking like the first and stopped within a month. It lives
 * in `@note/ui` for the reason `schema-form` and `time` do (ADR 0026): the two places that draw it are
 * the shell and a plugin inside a shadow root, and neither may import the other.
 *
 * **It holds no data.** Paging belongs to the caller — the shell reaches the platform through its
 * store and a plugin through `ctx.containers`, and those are not the same door. What this owns is the
 * window, the search box and the promise that the listing says when there is more of it.
 *
 * **Nothing here ever stops quietly.** A listing that has more pages says so and asks for the next
 * one as its end comes into view; a search that has not finished paging does not print a total it
 * cannot stand behind. The one thing this must never do is end at a round number and look complete.
 */
const props = withDefaults(
    defineProps<{
        items: readonly Container[];
        status: "loading" | "ready" | "failed";
        /**
         * Whether to draw only the rows in the window.
         *
         * True in a pane, which has a height and fills it. False in an embed, which is as tall as its
         * content inside somebody else's document: there is no viewport to measure, so there is no
         * window to compute and nothing that scrolling could ask for.
         */
        windowed?: boolean;
        /** More pages exist beyond `items`. */
        hasMore?: boolean;
        /** A page is in flight. */
        busy?: boolean;
        emptyTitle?: string;
        emptyHint?: string;
        searchPlaceholder?: string;
        /**
         * Whether this draws the search field itself, above the rows and outside the scroller.
         *
         * False for a caller that wants it somewhere else and has somewhere else to put it: a wiki
         * category is a page of prose with a list under it, and a search box pinned above the prose
         * reads as a search of the page rather than of the list. Such a caller draws `ListSearch` —
         * this same component, exported beside this one — inside its own `lead`, bound to the same
         * `query` model. What is turned off here is the placement, never the searching: the query is
         * the caller's either way, and it is the *server* that answers it.
         */
        searchable?: boolean;
        /**
         * Whether to offer the sort control beside the search field.
         *
         * Off for a caller whose rows are not a level of the tree in the server's order, and therefore
         * cannot be reordered by asking for them differently. On means the caller has bound
         * `v-model:sort` and `v-model:direction` to something that refetches — `usePagedChildren`
         * does; a caller that binds neither gets a control that changes a value nobody reads.
         */
        sortable?: boolean;
        /** Fixed, because the window is arithmetic rather than measurement. Matches the row below. */
        rowHeight?: number;
        /**
         * How many rows an unwindowed listing draws before it stops and says how many more there are.
         *
         * An embed has no viewport of its own, so it cannot window — but drawing every row of a
         * folder of eight thousand things into somebody else's document is not an embed, it is the
         * document disappearing under a listing. Past this many the footer says so and offers `openAll`,
         * which is where the whole listing lives. Ignored when {@link windowed}.
         */
        limit?: number;
    }>(),
    {
        windowed: false,
        hasMore: false,
        busy: false,
        emptyTitle: "Nothing in here yet",
        emptyHint: "This container holds other containers. Add one from the sidebar.",
        searchPlaceholder: "Search this list",
        searchable: true,
        sortable: true,
        rowHeight: 38,
        limit: undefined
    }
);

const emit = defineEmits<{
    open: [container: Container];
    /** The end is in view and there is more. The caller takes the next page. */
    more: [];
    retry: [];
    /** An unwindowed listing reached its {@link limit}: open the container, where all of it is. */
    openAll: [];
}>();

const query = defineModel<string>("query", { default: "" });
const sort = defineModel<ChildrenSort>("sort", { default: "tree" });
const direction = defineModel<SortDirection>("direction", { default: "asc" });

/** Searching hides the sort, and `paging.ts` is what makes that true of the rows and not only of the bar. */
const searching = computed(() => query.value !== "");

const OVERSCAN = 6;
/** How near the end the window has to come before the next page is asked for. */
const REACH_AHEAD = 20;

const listElement = useTemplateRef<HTMLElement>("listElement");
const viewport = ref<HTMLElement | undefined>(undefined);
const scrollTop = ref(0);
const viewportHeight = ref(0);
/** How far down the scrolled content the rows start, which is not zero — see `window.ts`. */
const listTop = ref(0);

const range = computed(() =>
    props.windowed
        ? visibleRange({
              scrollTop: scrollTop.value,
              listTop: listTop.value,
              viewportHeight: viewportHeight.value,
              rowHeight: props.rowHeight,
              count: props.items.length,
              overscan: OVERSCAN
          })
        : { first: 0, last: capped.value ? props.limit! : props.items.length }
);

/** An unwindowed listing with more rows than it draws — in hand, or on the server. */
const capped = computed(
    () => !props.windowed && props.limit !== undefined && (props.items.length > props.limit || props.hasMore)
);

/**
 * How many rows are past the cap, said only as precisely as it is known: while pages remain on the
 * server the count in hand is a floor, and it says `+` rather than inventing a total.
 */
const beyond = computed(() => {
    const rest = Math.max(0, props.items.length - (props.limit ?? props.items.length));
    return props.hasMore ? `${rest}+ more` : `${rest} more`;
});

const visible = computed(() =>
    props.items.slice(range.value.first, range.value.last).map((item, offset) => ({
        item,
        top: (range.value.first + offset) * props.rowHeight
    }))
);

/** The height the whole listing would occupy, so the scrollbar means what it says. */
const listHeight = computed(() => props.items.length * props.rowHeight);

/**
 * A listing is capped in a pane, for the same reason a document's column is: a row of
 * "Untitled · document" stretched across a 2000px screen is two words and a desert, with the type
 * label marooned nine hundred pixels from the name it belongs to. The search box takes the same cap
 * so that it lines up with the rows underneath rather than floating over them.
 *
 * **It is the document's column, `note-measured` (`@note/ui/base.css`)** — the same width and the
 * same centring, not a cap of this component's own. It was `max-w-4xl`, left against the pane's
 * padding, which is a second opinion about how wide content is and drifted the moment the document
 * measure moved: a wiki page opened at one width, and its category — the same content, one row of the
 * tree away — sat narrower and off to one side. Nothing here decides that any more.
 *
 * An embed is inside somebody else's column and is already as narrow as that column.
 */
const column = computed(() => (props.windowed ? "note-measured" : ""));

/**
 * What the line above the rows says about a search, which is **never nothing while there is a query**.
 *
 * The rule this exists for: a count that comes and goes is a strip that appears and disappears, and
 * the list under it moves a row's height on every keystroke — the search box says "12 matches", you
 * type one more letter, the line blanks while the request is in flight, the rows jump up, the answer
 * lands and they jump back down. Twice per keystroke, under the thing you are reading.
 *
 * So there are exactly two states. With no query there is no line at all, because there is nothing to
 * count — a folder's row count is not what somebody opened it to learn. With a query there is always
 * a line, and while an answer is in flight it keeps **the words it already had** rather than blanking:
 * a slightly stale count that is about to be replaced moves nothing, and a blank one moves everything.
 *
 * `+` where the paging has not finished, for the reason above — that is a floor and says so, which is
 * what the panel beside this one (`ContainerSearchPanel`) has always done with the same number.
 */
const held = ref("Searching…");

/**
 * Which query the rows in hand are the answer to, which is **not** the one in the box.
 *
 * `busy` alone is not enough to tell them apart, and getting that wrong is worse than showing
 * nothing: typing a letter leaves the old rows on screen (`paging.ts` keeps them on purpose) and does
 * not set `busy` until the debounce fires, so for two hundred milliseconds the listing holds thirty
 * rows for the *previous* search and a count computed from them would confidently say "30 matches"
 * about a word nobody has searched for yet. So the count only moves when a load has finished, and
 * what it finished answering is recorded here.
 */
const answered = ref<string | undefined>(undefined);

watch(
    () => props.busy,
    (now, before) => {
        if (before === true && now === false) {
            answered.value = query.value;
        }
    }
);

watch(
    [() => props.items.length, () => props.hasMore, answered, query],
    () => {
        if (query.value === "") {
            // Reset rather than keep: the next search opens on "Searching…" instead of flashing the
            // previous one's answer for a frame.
            held.value = "Searching…";
            return;
        }
        if (answered.value !== query.value) {
            // Still computing. Keep the words that are already there — see the note above.
            return;
        }
        const count = props.items.length;
        held.value = count === 1 && !props.hasMore ? "1 match" : `${count}${props.hasMore ? "+" : ""} matches`;
    },
    { immediate: true }
);

function onScroll(): void {
    const element = viewport.value;
    if (!element) {
        return;
    }
    scrollTop.value = element.scrollTop;
    viewportHeight.value = element.clientHeight;
    const list = listElement.value;
    if (list) {
        // Measured rather than remembered: the lead above the rows is somebody else's content and can
        // arrive, grow or reflow at any time. Two rects per scroll event, which is what the browser
        // is already doing to deliver the event.
        listTop.value = list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
    }
    reachAhead();
}

function reachAhead(): void {
    // Only a window reaches ahead. Unwindowed, `range.last` is always the end of what is in hand, so
    // this fired after every page and an embed quietly took the whole level whatever its caller asked.
    if (!props.windowed) {
        return;
    }
    if (props.hasMore && !props.busy && range.value.last + REACH_AHEAD >= props.items.length) {
        emit("more");
    }
}

let observer: ResizeObserver | undefined;

/**
 * Attaches to the scroll box once the listing exists. The viewport belongs to `ScrollArea` and is an
 * ancestor of the list, so it is found rather than declared — and in a plugin it is inside that
 * plugin's shadow root, which `closest` crosses no boundary to reach.
 */
function watchViewport(): void {
    if (!props.windowed || viewport.value) {
        return;
    }
    const found = listElement.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (!found) {
        return;
    }
    viewport.value = found;
    found.addEventListener("scroll", onScroll, { passive: true });
    observer = new ResizeObserver(onScroll);
    observer.observe(found);
    // The box the rows sit in as well as the viewport: a lead that loads after the first paint — a
    // description fetched from a wiki — changes where the rows start without changing the scroller.
    if (listElement.value?.parentElement) {
        observer.observe(listElement.value.parentElement);
    }
    onScroll();
}

/**
 * A page that did not fill the window asks for the next one straight away.
 *
 * Without this a listing stops wherever the first page ended whenever nothing makes it scroll: a tall
 * pane, a search that matches four rows in every hundred, a window somebody resized. Scrolling is how
 * paging is *usually* driven, and relying on it alone is how a listing silently stops.
 */
watch(
    () => [props.items.length, props.hasMore, props.busy, range.value.last] as const,
    () => reachAhead()
);

onBeforeUnmount(() => {
    viewport.value?.removeEventListener("scroll", onScroll);
    observer?.disconnect();
});
</script>

<template>
    <section class="flex min-h-0 flex-col" data-slot="container-list">
        <!--
            Outside the scroll area rather than sticky inside it: in a pane the header is a flex child
            of a box with a height, so it is on screen because of the layout and not because of a
            scroll position it has to keep up with. `sticky` earns its keep in an embed, where the
            scroller is the document around this and the box can be taller than the screen.

            **`--note-head` is how tall it is**, and that is not this component's number. Every top bar
            in the product is that height — the chat rail's, the conversation's, mail's list and its
            reader, the container search panel — because a listing opens *beside* those and the line
            under all of them is read as one line. The shell's `index.css` declares the token and it
            reaches this component inside a plugin's shadow root the way every other token does. It is
            also why the match count is no longer stacked under the field: a second line made this the
            one bar in the product that did not fit.
        -->
        <div
            v-if="searchable && (status === 'ready' || query !== '')"
            class="sticky top-0 z-10 shrink-0 border-b border-border bg-background [block-size:var(--note-head,3.25rem)]"
            :class="!windowed && 'px-4'"
            data-slot="container-list-head"
        >
            <div class="flex h-full items-center gap-1" :class="column">
                <ListSearch
                    v-model="query"
                    class="min-w-0 flex-1"
                    :placeholder="searchPlaceholder"
                    :show-count="false"
                />
                <!--
                    The sort, and **not while there is a query**.

                    A search is an answer to what was typed; an ordering imposed on top of it replaces
                    the one thing about the row order that had anything to do with the question.
                    `paging.ts` is what stops sending it, and this is the half that says so.

                    Collapsed rather than hidden. `grid-cols-[0fr]` takes the control's width away over
                    the same 200ms as the fade, so the field grows into the space instead of the
                    control vanishing and the field snapping wider a frame later — and it comes back
                    the same way when the box is cleared. `overflow-hidden` on the inner box is what
                    makes a zero-width column clip rather than overflow, and `pointer-events-none`
                    keeps something invisible from being clickable on the way out.
                -->
                <div
                    v-if="sortable"
                    class="grid transition-[grid-template-columns,opacity] duration-200 ease-out"
                    :class="searching ? 'pointer-events-none grid-cols-[0fr] opacity-0' : 'grid-cols-[1fr] opacity-100'"
                    :aria-hidden="searching"
                >
                    <div class="overflow-hidden">
                        <ListSort v-model:sort="sort" v-model:direction="direction" />
                    </div>
                </div>
            </div>
        </div>

        <!--
            How many matched — above the rows rather than under the field, which is the other place it
            never moves anything. Present for exactly as long as there is something in the box, and
            never blank in between: `held` is where that rule is written down.
        -->
        <div
            v-if="searchable && searching"
            class="sticky top-[var(--note-head,3.25rem)] z-10 shrink-0 bg-background pt-2 pb-1"
            :class="!windowed && 'px-4'"
            data-slot="container-list-count"
        >
            <p class="text-xs/[1rem] tabular-nums text-muted-foreground" :class="column" aria-live="polite">
                {{ held }}
            </p>
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <!--
                **No horizontal padding where the column is measured**, and this is the difference
                between lining up with a document and nearly lining up with one. Boxes here are
                `border-box`, so padding on the measured element is taken *out* of the measure: the
                rows would sit 3rem narrower than the document beside them and, once the column is
                centred rather than left-aligned, 1.5rem off the search box above them as well. The
                gutter a narrow pane needs comes from `note-measured` itself. An embed is not measured
                and keeps the inset it always had.
            -->
            <div class="flex flex-col gap-3" :class="[windowed ? 'py-5' : 'p-4', column]">
                <!--
                    Whatever the caller wants read before the list: a wiki category's description, and
                    nothing else so far. Inside the scroller, so it goes away as the rows are scrolled
                    rather than standing over them — a description is read once and a list is used.
                -->
                <slot name="lead" />

                <ul
                    v-if="status === 'loading'"
                    class="flex flex-col gap-0.5"
                    aria-busy="true"
                    aria-label="Loading contents"
                >
                    <li v-for="placeholder in 3" :key="placeholder" class="flex h-9 w-full items-center gap-2 px-2">
                        <!--
                            Deliberately not animated: three pulsing bars for a list that usually loads
                            in one frame is more distracting than the wait it covers.
                        -->
                        <span class="size-4 rounded-sm bg-muted" />
                        <span class="h-3 w-2/5 rounded-sm bg-muted" />
                    </li>
                </ul>

                <div
                    v-else-if="status === 'failed'"
                    class="flex select-none flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="container-list-error"
                >
                    <p class="text-sm text-muted-foreground">This container's contents could not be loaded.</p>
                    <Button variant="outline" size="sm" type="button" @click="emit('retry')">Try again</Button>
                </div>

                <!-- Two different nothings, and saying which is most of the value of saying anything. -->
                <div
                    v-else-if="items.length === 0 && query !== ''"
                    class="flex select-none flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="container-list-no-matches"
                >
                    <p class="font-semibold">Nothing here matches “{{ query }}”</p>
                    <p class="text-sm text-muted-foreground">
                        The whole list was searched, not only the part that has been scrolled to.
                    </p>
                </div>

                <div
                    v-else-if="items.length === 0"
                    class="flex select-none flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="container-list-empty"
                >
                    <p class="font-semibold">{{ emptyTitle }}</p>
                    <p class="text-sm text-muted-foreground">{{ emptyHint }}</p>
                </div>

                <ul
                    v-else
                    ref="listElement"
                    class="flex flex-col gap-0.5"
                    :class="windowed && 'relative block'"
                    :style="windowed ? { height: `${listHeight}px` } : undefined"
                    data-testid="container-list-items"
                    @vue:mounted="watchViewport"
                >
                    <li
                        v-for="entry in visible"
                        :key="entry.item.id"
                        :class="windowed && 'absolute inset-x-0'"
                        :style="windowed ? { top: `${entry.top}px`, height: `${rowHeight}px` } : undefined"
                    >
                        <button
                            type="button"
                            class="flex h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                            :data-container-id="entry.item.id"
                            :data-container-type="entry.item.type"
                            @click="emit('open', entry.item)"
                        >
                            <!--
                                The caller's glyph, not a shape of this component's own: a listing that
                                drew a folder and a page would rename every calendar, mail account and
                                drawing in it to "file".
                            -->
                            <slot name="icon" :item="entry.item" />
                            <span class="truncate">{{ entry.item.title.trim() || "Untitled" }}</span>
                            <!--
                                A link says so at the end of its name, exactly as it does in the tree:
                                the title, the icon and the type are all the target's, so without this
                                the row is indistinguishable from the container itself.
                            -->
                            <Link2
                                v-if="entry.item.linkTo"
                                class="size-3.5 shrink-0 text-muted-foreground"
                                aria-label="Link"
                                data-slot="container-list-link-badge"
                            />
                            <span class="flex-1" />
                            <!--
                                **When, not what.** The column used to be the raw type name, which is
                                the one thing every row in a folder of documents has in common — and
                                the icon to its left has already said it, in a shape you do not have to
                                read. What a listing is actually asked is which of these is the recent
                                one, so that is what the column answers, with the exact moment on hover
                                (`RelativeTime`).

                                It shows **the field the listing is sorted by** where that is one of
                                the two dates: a column of "3 d" beside rows ordered by creation is a
                                number that does not explain the order it is in. Sorted by name or by
                                the tree's own order it falls back to when the row was last edited,
                                which is the freshness question people ask of a folder.

                                **The thing's own dates, not ours** (ADR 0184) — the same rule the
                                server sorted these rows by. A message from 2019 mirrored this
                                afternoon is in the 2019 place in the order, and a column reading "2 h"
                                beside it would be the one number on screen contradicting the order it
                                is explaining.
                            -->
                            <slot name="meta" :item="entry.item">
                                <RelativeTime
                                    :value="
                                        sort === 'created' ? shownCreatedAt(entry.item) : shownUpdatedAt(entry.item)
                                    "
                                    class="shrink-0 text-xs tabular-nums text-muted-foreground"
                                />
                            </slot>
                        </button>
                    </li>
                </ul>

                <!--
                    The end of the list says whether it is the end. Scrolling is what normally asks for
                    the next page, so the button is the answer to every case where scrolling cannot —
                    a window taller than the rows in it, a pointer that never entered the pane, a
                    listing already at the bottom when the last page landed.
                -->
                <!--
                    An unwindowed listing that stopped at its cap says how much it left out and where
                    the rest is, instead of loading it into somebody else's document.
                -->
                <div
                    v-if="capped && status === 'ready'"
                    class="flex items-center justify-between gap-2 px-2 text-sm text-muted-foreground"
                    data-testid="container-list-capped"
                >
                    <span class="tabular-nums">and {{ beyond }}</span>
                    <Button variant="ghost" size="sm" type="button" @click="emit('openAll')">Open to see all</Button>
                </div>

                <div
                    v-else-if="hasMore && status === 'ready'"
                    class="flex items-center justify-center gap-2 py-2 text-sm text-muted-foreground"
                    data-testid="container-list-more"
                >
                    <template v-if="busy">Loading more…</template>
                    <Button v-else variant="ghost" size="sm" type="button" @click="emit('more')">
                        Load the rest
                    </Button>
                </div>
            </div>
        </ScrollArea>
    </section>
</template>
