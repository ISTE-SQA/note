<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import { openContainer, openSearchHit } from "@/components/search/navigate";
import { collapseBlocks } from "@/components/search/rows";
import SearchFilters from "@/components/search/SearchFilters.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { Input } from "@note/ui/input";
import PluginHitRow from "@/components/search/PluginHitRow.vue";
import { rowContextFor } from "@/components/search/rows";
import { fromIndex } from "@/state/container-search";
import { cn } from "@note/ui/lib/utils";
import { ScrollArea } from "@note/ui/scroll-area";
import { containerIcon, ensureIcons } from "@/components/sidebar/icons";
import { containersById, findContainers } from "@/state/containers";
import { recentContainers } from "@/state/recents";
import { createSearchController, ensureContainerTypes } from "@/state/search";
import { consumeSeed, seedFor } from "@/state/start";
import { paneViewKey, tabViewKey, viewScope } from "@/state/view-state";
import { useIntersectionObserver } from "@vueuse/core";
import { Loader2, Search } from "@lucide/vue";
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    useTemplateRef,
    watch,
    type Component,
    type ComponentPublicInstance
} from "vue";

/**
 * The start page: what a pane shows when it has nothing open, and what the new-tab button opens
 * (Note.md §6.3).
 *
 * It replaced two things at once — the "pick a container in the sidebar" shrug, and the separate
 * `/search` view with its own route, its own URL state and its own back button. Both were a page you
 * had to leave to do anything, which is the wrong shape for the thing people start with, which is
 * finding something.
 *
 * So: one box, and it searches as you type. Nothing is submitted to get results, the filters are a row
 * of pills under it rather than a form, and opening a hit takes this tab's place the way a browser's
 * new tab page gives way to what you opened from it.
 *
 * The agent is deliberately *not* here. It had a second box for a while, and two boxes meant deciding
 * which one you were in before you could type — for a thing that already has a button of its own in
 * the corner of every pane and a shortcut on the keyboard.
 */
const props = defineProps<{
    /**
     * The pane this page is in. Kept for the tab strip's sake; a hit opens in the focused pane.
     *
     * Absent on the **new-workspace page**, which is this same page with no workspace behind it at all
     * (§6.1) — there is no pane there yet, and opening something is what makes one.
     */
    paneId?: string;
    /** The start tab, when there is one. An empty pane shows this page without a tab of its own. */
    tabId?: string;
    /** Whether to take the caret on arrival. False in a pane that is not the focused one. */
    autofocus?: boolean;
    /**
     * The phone's Search screen (`MobileSearch`), which is this page with no tab at all: the screen
     * names the place where its term is kept and where a seed for it is left, and it already has a
     * header, so the brand mark and the new-tab page's air above the box go.
     */
    screen?: string;
}>();

const emit = defineEmits<{
    /** Something was opened from here — which on the phone's screen means the page comes forward. */
    opened: [];
}>();

const controller = createSearchController({ limit: 20 });
const { term, filters, hits: found, status, error, hasMore, loadingMore } = controller;

/**
 * One row per place (`collapseBlocks`): a table made on a page is drawn as that page, so a word found
 * in a cell *and* in the prose around it is one result rather than two rows with the same name.
 */
const hits = computed(() => collapseBlocks(found.value));

/**
 * What was typed into the box belongs to the **tab**, not to this component (`state/view-state.ts`).
 *
 * The controller is built per instance and this page is rebuilt whenever the layout tree changes
 * shape around it — splitting a pane is enough — so a half-typed search vanished for reasons that had
 * nothing to do with searching. Seeded on the way in and mirrored on the way out; the search itself
 * re-runs from the term, which is cheap and is the only part that has to be current.
 */
const scope = props.tabId
    ? tabViewKey(props.tabId)
    : props.paneId
      ? paneViewKey(props.paneId)
      : (props.screen ?? "new-workspace");
const kept = viewScope(scope).ref("term", "");
if (kept.value) {
    term.value = kept.value;
}
watch(term, (value) => {
    kept.value = value;
});

/**
 * The box, reached through `$el`.
 *
 * `Input` is a shadcn-vue component (CLI-owned, `packages/ui/src/components/ui/`), so a `ref` on it
 * names the *component* and not the `<input>` inside it — and the component has no `focus`. Typed as
 * an element, `searchBox.value?.focus()` compiled, read like the line it replaced when this was a bare
 * `<input>`, and threw `focus is not a function` at every arrival on the page: no caret in the search
 * box, and a stack trace in the console pointing at whatever had opened the tab. Same idiom as
 * `ContainerSearchPanel` and `ConfigureContainerDialog`, which is where it should have come from.
 */
const searchBox = useTemplateRef<InstanceType<typeof Input>>("searchBox");

function focusBox(): void {
    // **Never out from under the sidebar.** Opening the first container of an empty workspace is what
    // *creates* the workspace (`LayoutRoot`), and the empty pane it makes mounts one of these for the
    // frame before the tab arrives — so a start page on its way out autofocuses, and what it takes
    // the caret from is the tree row the click just put it on. That row is the one the keyboard is
    // aimed at (`sidebar/state.ts`), so the cost was `Delete` doing nothing after the first click of
    // a session and working after every one that came later.
    if (document.activeElement?.closest("[data-slot=container-row]")) {
        return;
    }
    (searchBox.value?.$el as HTMLInputElement | undefined)?.focus();
}

onMounted(() => {
    void ensureContainerTypes();
    ensureIcons();
    // The shortlist is ids, and a container it names may be one this tab has never listed. Asked for
    // in **one** batch, where one that is deleted or unshared is simply missing — sixteen single `GET`s
    // were sixteen 404s in the console for anything gone since it was last opened.
    const unknown = recentContainers.value
        .slice(0, suggestionLimit * 2)
        .map((entry) => entry.id)
        .filter((id) => !containersById.has(id));
    if (unknown.length > 0) {
        // best-effort cache warm: a suggestion not in the cache is left out, and the next visit asks again
        void findContainers(unknown).catch(() => undefined);
    }
    if (props.autofocus) {
        void nextTick(() => focusBox());
    }
});

onBeforeUnmount(() => {
    controller.dispose();
});

defineExpose({ focusBox });

/**
 * A term handed in by whoever opened this page — the palette's "search everything for …", the shell's
 * search command. Consumed on arrival: it says what the page *opens* with, and a box that has been
 * typed into must not snap back to it.
 */
const seedKey = props.tabId ?? props.screen;
watch(
    () => (seedKey ? seedFor(seedKey) : undefined),
    (seed) => {
        if (!seed || !seedKey) {
            return;
        }
        consumeSeed(seedKey);
        if (seed.term !== undefined) {
            term.value = seed.term;
        }
        void nextTick(() => focusBox());
    },
    { immediate: true }
);

const summary = computed(() => {
    if (status.value === "loading") {
        return "Searching…";
    }
    if (status.value !== "ready") {
        return "";
    }
    const count = hits.value.length;
    const noun = count === 1 ? "result" : "results";
    return hasMore.value ? `First ${count} ${noun}` : `${count} ${noun}`;
});

// --- the next page ------------------------------------------------------------------------------

/**
 * Paging by scrolling. The button that used to say "Show more" was a second gesture asking the same
 * question the scroll already asked, and it had the further problem of being the thing at the bottom
 * of the list — so reaching the end of the results meant reaching a button rather than more results.
 *
 * `root` is the scroller rather than the viewport: this page is a pane, and a pane is not the window.
 */
const resultsArea = useTemplateRef<ComponentPublicInstance>("resultsArea");
const sentinel = useTemplateRef<HTMLElement>("sentinel");

const scroller = computed(() => {
    const root = resultsArea.value?.$el as HTMLElement | undefined;
    return (root?.querySelector("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? null;
});

useIntersectionObserver(
    sentinel,
    ([entry]) => {
        if (entry?.isIntersecting) {
            controller.loadMore();
        }
    },
    { root: scroller, rootMargin: "400px" }
);

// --- what to offer when nothing is being searched -----------------------------------------------

/** Enough to be a shortcut, few enough that the page is still mostly white space. */
const suggestionLimit = 8;

/**
 * Nothing typed and nothing filtered: the page offers what this browser keeps opening, ranked by
 * frecency (`state/recents.ts`). "Recently updated" was the other candidate and is a worse answer —
 * it is a list of what changed, which on a shared instance is mostly other people's work.
 */
const idle = computed(() => status.value === "idle" && hits.value.length === 0);

const suggestions = computed(() =>
    recentContainers.value
        .map((entry) => containersById.get(entry.id))
        .filter((container): container is NonNullable<typeof container> => container !== undefined)
        .slice(0, suggestionLimit)
);

// --- the keyboard -------------------------------------------------------------------------------

/**
 * Which row the arrow keys are on: an index into what the page is listing right now — the results
 * while something is asked, the suggestions while nothing is — or `-1` for none.
 *
 * The same walk as `ContainerSearchPanel`: up and down move, the list wraps, Enter opens the row that
 * is marked and the top one when none is. The caret stays in the box throughout, so typing carries on
 * from wherever the arrows left off.
 */
const cursor = ref(-1);

/** The rows the arrows walk, whichever list is on the page. */
const rowCount = computed(() =>
    hits.value.length > 0 ? hits.value.length : idle.value ? suggestions.value.length : 0
);

// A new question is a new list, and a mark left on row nine of the old one names nothing in it. Not
// the hits themselves: a next page arriving under the marked row must leave it where it is.
watch([term, () => JSON.stringify(filters), idle], () => {
    cursor.value = -1;
});
watch(rowCount, (count) => {
    if (cursor.value >= count) {
        cursor.value = -1;
    }
});

const results = useTemplateRef<HTMLElement>("results");

function move(delta: number): void {
    const count = rowCount.value;
    if (count === 0) {
        return;
    }
    // From no mark, down is the first row and up is the last.
    const next = cursor.value === -1 ? (delta > 0 ? 0 : count - 1) : cursor.value + delta;
    cursor.value = ((next % count) + count) % count;
    void nextTick(() => {
        results.value?.querySelector("[data-active=true]")?.scrollIntoView({ block: "nearest" });
    });
}

/** Enter: the marked row, or the top hit — the results are already there to be picked from. */
function openMarked(): void {
    if (hits.value.length > 0) {
        const hit = hits.value[cursor.value] ?? hits.value[0];
        if (hit) {
            void openHit(hit);
        }
        return;
    }
    const suggestion = idle.value ? suggestions.value[cursor.value] : undefined;
    if (suggestion) {
        void openSuggestion(suggestion.id);
    }
}

async function openHit(hit: (typeof hits.value)[number]): Promise<void> {
    await openSearchHit(hit, { query: term.value });
    emit("opened");
}

async function openSuggestion(containerId: string): Promise<void> {
    await openContainer(containerId, { exact: true });
    emit("opened");
}

function onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) {
        return;
    }
    switch (event.key) {
        case "ArrowDown":
            move(1);
            break;
        case "ArrowUp":
            move(-1);
            break;
        case "Enter":
            openMarked();
            break;
        default:
            return;
    }
    event.preventDefault();
}

function iconOf(container: { icon: string | null; type: string }): Component {
    return containerIcon(container);
}

/** Where it lives, so two things called "Notes" can be told apart. */
function pathOf(containerId: string): string {
    const parts: string[] = [];
    let parent = containersById.get(containerId)?.parentId ?? null;
    for (let depth = 0; parent && depth < 16; depth += 1) {
        const container = containersById.get(parent);
        if (!container) {
            break;
        }
        parts.unshift(container.title);
        parent = container.parentId;
    }
    return parts.join(" / ");
}
</script>

<template>
    <!--
        The page itself does not scroll: the box you type into stays where your hands left it, and the
        results move under it. A page that scrolled as a whole pushed the search box off the top the
        moment there were more than a screenful of hits — which is precisely when you want to change
        what you asked.
    -->
    <div class="flex h-full min-h-0 flex-col bg-background" data-testid="start-page">
        <div
            :class="
                cn(
                    'mx-auto flex w-full max-w-2xl shrink-0 flex-col gap-3 pb-3',
                    props.screen ? 'px-3 pt-1' : 'px-6 pt-12'
                )
            "
        >
            <BrandMark v-if="!props.screen" class="size-9 self-center" />

            <!--
                Not an `Input`: the box is a row — an icon, the field, a spinner — and the field inside
                it has no border of its own. What it *does* wear is the same focus highlight every
                other field in the product wears, written out here rather than borrowed, because the
                thing being focused is a child. It used to light up in a way of its own (a 40% brand
                border, a shadow), which on a dark ground was very nearly nothing at all.
            -->
            <!--
                The shared field, sized up — not a bare `<input>` in a box that imitates one.
                The box was a hand-rolled copy of `Input`'s border, shadow and focus ring, which is a
                second answer to what a field looks like and drifts from the first the moment either
                is touched. The icon and the spinner ride inside it.
            -->
            <div class="relative">
                <Search
                    class="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                    ref="searchBox"
                    v-model="term"
                    type="text"
                    class="h-13 rounded-xl bg-card pr-11 pl-11 text-sm md:text-sm"
                    placeholder="Search everything you can read"
                    aria-label="Search everything you can read"
                    data-testid="start-search-input"
                    @keydown="onKeydown"
                />
                <Loader2
                    v-if="status === 'loading'"
                    class="absolute top-1/2 right-4 size-4 -translate-y-1/2 animate-spin text-muted-foreground"
                />
            </div>

            <div class="flex min-h-8 flex-wrap items-center gap-2">
                <SearchFilters
                    v-model:types="filters.types"
                    v-model:container-id="filters.containerId"
                    v-model:from="filters.from"
                    v-model:to="filters.to"
                    v-model:created-from="filters.createdFrom"
                    v-model:created-to="filters.createdTo"
                />
                <span v-if="summary" class="ml-auto text-xs text-muted-foreground">{{ summary }}</span>
            </div>
        </div>

        <ScrollArea ref="resultsArea" class="min-h-0 flex-1">
            <div
                ref="results"
                :class="cn('mx-auto flex w-full max-w-2xl flex-col gap-3 pb-12', props.screen ? 'px-3' : 'px-6')"
            >
                <p v-if="error" class="rounded-md border border-destructive/40 p-4 text-sm text-destructive">
                    {{ error }}
                </p>

                <ul class="flex flex-col gap-1" data-testid="search-results">
                    <li v-for="(hit, index) in hits" :key="hit.containerId">
                        <button
                            type="button"
                            class="flex w-full items-start gap-2 rounded-md border border-transparent px-3 py-2 text-left hover:border-border hover:bg-accent/50 data-[active=true]:border-border data-[active=true]:bg-accent"
                            data-testid="search-hit"
                            :data-active="index === cursor"
                            @click="openHit(hit)"
                        >
                            <PluginHitRow
                                v-if="rowContextFor(hit)"
                                :hit="fromIndex(hit)"
                                :ctx="rowContextFor(hit)!"
                                :query="term"
                            />
                            <SearchHitRow v-else :hit="hit" show-snippet show-date :query="term" />
                        </button>
                    </li>
                </ul>

                <!--
                    The next page, asked for by arriving at it rather than by pressing a button that
                    says so. The sentinel sits a screenful below the last hit (`rootMargin`), so the
                    request is already in flight by the time the bottom of the list is on screen.
                -->
                <div
                    v-if="hasMore"
                    ref="sentinel"
                    class="flex justify-center py-4 text-xs text-muted-foreground"
                    data-testid="search-more"
                >
                    <Loader2 v-if="loadingMore" class="size-4 animate-spin" />
                </div>

                <p
                    v-if="status === 'ready' && hits.length === 0"
                    class="py-6 text-center text-sm text-muted-foreground select-none"
                    data-testid="search-empty"
                >
                    Nothing matches. Quoted phrases, <code>or</code> and a leading <code>-</code> to exclude all work
                    here.
                </p>

                <!-- Nothing asked for yet: what this browser keeps opening. -->
                <template v-else-if="idle && suggestions.length > 0">
                    <p class="select-none px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                        Jump back in
                    </p>
                    <ul class="flex flex-col gap-1" data-testid="start-suggestions">
                        <li v-for="(container, index) in suggestions" :key="container.id">
                            <button
                                type="button"
                                class="flex w-full items-center gap-2 rounded-md border border-transparent px-3 py-2 text-left text-sm hover:border-border hover:bg-accent/50 data-[active=true]:border-border data-[active=true]:bg-accent"
                                data-testid="start-suggestion"
                                :data-active="index === cursor"
                                :data-container-id="container.id"
                                @click="openSuggestion(container.id)"
                            >
                                <component :is="iconOf(container)" class="size-4 shrink-0 text-muted-foreground" />
                                <span class="truncate">{{ container.title || "Untitled" }}</span>
                                <span class="truncate text-xs text-muted-foreground">{{ pathOf(container.id) }}</span>
                            </button>
                        </li>
                    </ul>
                </template>
            </div>
        </ScrollArea>
    </div>
</template>
