<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import { openContainer } from "@/components/search/navigate";
import SearchFilters from "@/components/search/SearchFilters.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { containersById, ensureContainer } from "@/state/containers";
import { recentContainers } from "@/state/recents";
import { createSearchController, describeContainerType, ensureContainerTypes } from "@/state/search";
import { consumeSeed, seedFor } from "@/state/start";
import { Loader2, Search } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, useTemplateRef, watch, type Component } from "vue";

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
    /** The pane this page is in. Kept for the tab strip's sake; a hit opens in the focused pane. */
    paneId: string;
    /** The start tab, when there is one. An empty pane shows this page without a tab of its own. */
    tabId?: string;
    /** Whether to take the caret on arrival. False in a pane that is not the focused one. */
    autofocus?: boolean;
}>();

const controller = createSearchController({ limit: 20 });
const { term, filters, hits, status, error, hasMore, loadingMore } = controller;

const searchBox = useTemplateRef<HTMLInputElement>("searchBox");

onMounted(() => {
    void ensureContainerTypes();
    ensureIcons();
    // The shortlist is ids: a container it names may be one this tab has never listed — opened in
    // another window, or before a reload. Asked for once each, and dropped if it is gone.
    for (const entry of recentContainers.value.slice(0, suggestionLimit * 2)) {
        if (!containersById.has(entry.id)) {
            void ensureContainer(entry.id).catch(() => undefined);
        }
    }
    if (props.autofocus) {
        void nextTick(() => searchBox.value?.focus());
    }
});

onBeforeUnmount(() => {
    controller.dispose();
});

/**
 * A term handed in by whoever opened this page — the palette's "search everything for …", the shell's
 * search command. Consumed on arrival: it says what the page *opens* with, and a box that has been
 * typed into must not snap back to it.
 */
watch(
    () => (props.tabId ? seedFor(props.tabId) : undefined),
    (seed) => {
        if (!seed || !props.tabId) {
            return;
        }
        consumeSeed(props.tabId);
        if (seed.term !== undefined) {
            term.value = seed.term;
        }
        void nextTick(() => searchBox.value?.focus());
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

/** Enter opens the top hit — the results are already there to be picked from. */
function openFirstHit(): void {
    const first = hits.value[0];
    if (first) {
        void openContainer(first.containerId);
    }
}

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

function iconOf(container: { icon: string | null; type: string }): Component {
    return resolveIcon(container.icon ?? describeContainerType(container.type)?.icon);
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
    <ScrollArea class="h-full" data-testid="start-page">
        <div class="mx-auto flex w-full max-w-2xl flex-col gap-4 px-6 pt-16 pb-12">
            <div class="flex flex-col items-center gap-2 pb-2">
                <BrandMark class="size-9" />
                <p class="text-sm text-muted-foreground">Find something.</p>
            </div>

            <div
                class="flex items-center gap-3 rounded-xl border bg-card px-4 py-3.5 shadow-xs transition-shadow focus-within:border-brand/40 focus-within:shadow-sm"
            >
                <Search class="size-4 shrink-0 text-muted-foreground" />
                <input
                    ref="searchBox"
                    v-model="term"
                    type="text"
                    class="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                    placeholder="Search everything you can read"
                    aria-label="Search everything you can read"
                    data-testid="start-search-input"
                    @keydown.enter.prevent="openFirstHit"
                />
                <Loader2 v-if="status === 'loading'" class="size-4 shrink-0 animate-spin text-muted-foreground" />
            </div>

            <div class="flex min-h-8 flex-wrap items-center gap-2">
                <SearchFilters
                    v-model:types="filters.types"
                    v-model:container-id="filters.containerId"
                    v-model:from="filters.from"
                    v-model:to="filters.to"
                />
                <span v-if="summary" class="ml-auto text-xs text-muted-foreground">{{ summary }}</span>
            </div>

            <p v-if="error" class="rounded-md border border-destructive/40 p-4 text-sm text-destructive">
                {{ error }}
            </p>

            <ul class="flex flex-col gap-1" data-testid="search-results">
                <li v-for="hit in hits" :key="hit.containerId">
                    <button
                        type="button"
                        class="flex w-full items-start gap-2 rounded-md border border-transparent px-3 py-2 text-left hover:border-border hover:bg-accent/50"
                        data-testid="search-hit"
                        @click="openContainer(hit.containerId)"
                    >
                        <SearchHitRow :hit="hit" show-snippet show-date />
                    </button>
                </li>
            </ul>

            <div v-if="hasMore" class="flex justify-center">
                <Button
                    variant="outline"
                    :disabled="loadingMore"
                    data-testid="search-more"
                    @click="controller.loadMore()"
                >
                    <Loader2 v-if="loadingMore" class="size-4 animate-spin" />
                    Show more
                </Button>
            </div>

            <p
                v-if="status === 'ready' && hits.length === 0"
                class="py-6 text-center text-sm text-muted-foreground"
                data-testid="search-empty"
            >
                Nothing matches. Quoted phrases, <code>or</code> and a leading <code>-</code> to exclude all work here.
            </p>

            <!-- Nothing asked for yet: what this browser keeps opening. -->
            <template v-else-if="idle && suggestions.length > 0">
                <p class="px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">Jump back in</p>
                <ul class="flex flex-col gap-1" data-testid="start-suggestions">
                    <li v-for="container in suggestions" :key="container.id">
                        <button
                            type="button"
                            class="flex w-full items-center gap-2 rounded-md border border-transparent px-3 py-2 text-left text-sm hover:border-border hover:bg-accent/50"
                            data-testid="start-suggestion"
                            :data-container-id="container.id"
                            @click="openContainer(container.id)"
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
</template>
