<script setup lang="ts">
import { openContainer } from "@/components/search/navigate";
import SearchFilters from "@/components/search/SearchFilters.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { createSearchController, ensureContainerTypes } from "@/state/search";
import { ArrowLeft, Loader2, Search } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import type { LocationQuery, LocationQueryValue } from "vue-router";
import { useRoute, useRouter } from "vue-router";

/**
 * The full search view (Note.md §3.6): the same index as the palette, with the filters a one-line
 * palette has no room for and with paging over `offset`/`hasMore`.
 *
 * The whole query lives in the URL. A search is a thing people send each other — "look at what comes
 * up for this" — and a view whose state is only in memory cannot be sent, reloaded, or bookmarked.
 */
const route = useRoute();
const router = useRouter();

const controller = createSearchController({ limit: 20 });
const { term, filters, hits, status, error, hasMore, loadingMore } = controller;

/** `?type=a&type=b` arrives as a string or an array depending on how many there are. */
function asArray(value: LocationQueryValue | LocationQueryValue[] | undefined): string[] {
    if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    }
    return typeof value === "string" && value.length > 0 ? [value] : [];
}

function asText(value: LocationQueryValue | LocationQueryValue[] | undefined): string | undefined {
    const [first] = asArray(value);
    return first;
}

onMounted(() => {
    term.value = asText(route.query.q) ?? "";
    filters.types = asArray(route.query.type);
    filters.containerId = asText(route.query.container);
    filters.from = asText(route.query.from);
    filters.to = asText(route.query.to);
    // Nothing is run here on purpose: assigning the term and the filters is what starts a search, and
    // it goes through the same debounce as typing does.
    void ensureContainerTypes();
});

onBeforeUnmount(() => {
    controller.dispose();
});

const locationQuery = computed<LocationQuery>(() => {
    const query: LocationQuery = {};
    if (term.value.trim()) {
        query.q = term.value.trim();
    }
    if (filters.types.length > 0) {
        query.type = [...filters.types];
    }
    if (filters.containerId) {
        query.container = filters.containerId;
    }
    if (filters.from) {
        query.from = filters.from;
    }
    if (filters.to) {
        query.to = filters.to;
    }
    return query;
});

// `replace` rather than `push`: a search box is one destination, and every keystroke earning a history
// entry would make the back button spell the query out backwards.
watch(locationQuery, (query) => {
    void router.replace({ name: "search", query });
});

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

async function back(): Promise<void> {
    await router.push({ name: "shell" });
}
</script>

<template>
    <div class="flex h-full flex-col bg-background text-foreground">
        <header class="flex h-12 shrink-0 items-center gap-3 border-b px-3">
            <Button variant="ghost" size="icon" aria-label="Back to the shell" @click="back">
                <ArrowLeft class="size-4" />
            </Button>
            <span class="font-semibold">Search</span>
        </header>

        <ScrollArea class="min-h-0 flex-1">
            <div class="mx-auto flex w-full max-w-3xl flex-col gap-4 p-6">
                <form class="flex items-center gap-2" @submit.prevent="controller.runNow()">
                    <div class="relative flex-1">
                        <Search class="absolute top-2.5 left-3 size-4 text-muted-foreground" />
                        <Input
                            v-model="term"
                            class="pl-9"
                            placeholder="Search everything you can read"
                            aria-label="Search query"
                            autofocus
                            data-testid="search-view-input"
                        />
                    </div>
                    <Button type="submit">Search</Button>
                </form>

                <SearchFilters
                    v-model:types="filters.types"
                    v-model:container-id="filters.containerId"
                    v-model:from="filters.from"
                    v-model:to="filters.to"
                />

                <div class="flex h-5 items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 v-if="status === 'loading'" class="size-3.5 animate-spin" />
                    <span>{{ summary }}</span>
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
                    class="py-10 text-center text-sm text-muted-foreground"
                    data-testid="search-empty"
                >
                    Nothing matches. Quoted phrases, <code>or</code> and a leading <code>-</code> to exclude all work
                    here.
                </p>
                <p v-else-if="status === 'idle'" class="py-10 text-center text-sm text-muted-foreground">
                    Type something to search every container you can read.
                </p>
            </div>
        </ScrollArea>
    </div>
</template>
