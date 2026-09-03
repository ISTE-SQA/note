<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Link2 } from "@lucide/vue";
import { ScrollArea } from "@note/ui/scroll-area";
import ListSearch from "./ListSearch.vue";
import { visibleRange } from "./window.js";
import type { Container } from "@note/protocol";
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
        /** Fixed, because the window is arithmetic rather than measurement. Matches the row below. */
        rowHeight?: number;
    }>(),
    {
        windowed: false,
        hasMore: false,
        busy: false,
        emptyTitle: "Nothing in here yet",
        emptyHint: "This container holds other containers. Add one from the sidebar.",
        searchPlaceholder: "Search this list",
        searchable: true,
        rowHeight: 38
    }
);

const emit = defineEmits<{
    open: [container: Container];
    /** The end is in view and there is more. The caller takes the next page. */
    more: [];
    retry: [];
}>();

const query = defineModel<string>("query", { default: "" });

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
        : { first: 0, last: props.items.length }
);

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
 * An embed is inside somebody else's column and is already as narrow as that column.
 */
const column = computed(() => (props.windowed ? "max-w-4xl" : ""));

/**
 * A count only once it is the whole answer.
 *
 * While there are pages left, `items.length` is how far the paging has got and not how many rows
 * match — printing it would be the same silent half-truth as a listing that stops at two hundred.
 */
const matches = computed(() => (props.hasMore ? undefined : props.items.length));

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
        -->
        <div
            v-if="searchable && (status === 'ready' || query !== '')"
            class="sticky top-0 z-10 shrink-0 border-b border-border bg-background px-4 py-2"
            :class="windowed && 'px-6'"
        >
            <div :class="column">
                <ListSearch v-model="query" :placeholder="searchPlaceholder" :matches="matches" :busy="busy" />
            </div>
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <div class="flex flex-col gap-3 p-4" :class="[windowed && 'px-6 py-5', column]">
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
                    class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="container-list-error"
                >
                    <p class="text-sm text-muted-foreground">This container's contents could not be loaded.</p>
                    <Button variant="outline" size="sm" type="button" @click="emit('retry')">Try again</Button>
                </div>

                <!-- Two different nothings, and saying which is most of the value of saying anything. -->
                <div
                    v-else-if="items.length === 0 && query !== ''"
                    class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="container-list-no-matches"
                >
                    <p class="font-semibold">Nothing here matches “{{ query }}”</p>
                    <p class="text-sm text-muted-foreground">
                        The whole list was searched, not only the part that has been scrolled to.
                    </p>
                </div>

                <div
                    v-else-if="items.length === 0"
                    class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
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
                            <slot name="meta" :item="entry.item">
                                <span class="shrink-0 text-xs text-muted-foreground">{{ entry.item.type }}</span>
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
                <div
                    v-if="hasMore && status === 'ready'"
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
