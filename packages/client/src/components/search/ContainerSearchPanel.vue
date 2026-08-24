<script setup lang="ts">
import { openSearchHit } from "@/components/search/navigate";
import PluginHitRow from "@/components/search/PluginHitRow.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { answeringOffline } from "@/lib/api";
import { containerInstance } from "@/state/container-instances";
import { closeContainerSearch, containerSearchPanel, searchPanelWidth } from "@/state/container-search";
import { containerTypeFor } from "@/state/plugins";
import { openPalette } from "@/state/search";
import { ScrollArea } from "@note/ui/scroll-area";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import type { ContainerSearchHit } from "@note/plugin-api";
import { useIntersectionObserver } from "@vueuse/core";
import { Loader2, Search, X } from "@lucide/vue";
import { computed, nextTick, useTemplateRef, watch, type ComponentPublicInstance } from "vue";

/**
 * `Ctrl+F` inside a container: the panel beside it, and what is found inside (ADR 0059).
 *
 * The shell draws all of this — the box, the count, the paging, the keyboard — because none of it
 * differs by container type. The three things that do are the type's: which hits come back
 * (`search`), how a row is drawn (`renderHit`) and what clicking one does (`reveal`). Each has a
 * platform default, which is why the panel works in every container whether or not its plugin has
 * ever heard of it.
 */
const props = defineProps<{ viewKey: string; containerId: string }>();

const panel = computed(() => containerSearchPanel(props.viewKey, props.containerId));

const term = computed({
    get: () => panel.value.term.value,
    set: (value: string) => {
        panel.value.term.value = value;
    }
});

const hits = computed(() => panel.value.hits.value);
const status = computed(() => panel.value.status.value);
const error = computed(() => panel.value.error.value);
const hasMore = computed(() => panel.value.hasMore.value);
const loadingMore = computed(() => panel.value.loadingMore.value);

const box = useTemplateRef<ComponentPublicInstance>("box");
const resultsArea = useTemplateRef<ComponentPublicInstance>("resultsArea");
const sentinel = useTemplateRef<HTMLElement>("sentinel");
const root = useTemplateRef<HTMLElement>("root");

/** The instance mounted in this view, which is what answers `search`, `reveal` and draws the rows. */
const instance = computed(() => containerInstance(props.viewKey));

/**
 * Offline, a subtree filter is not answered at all — ADR 0044 declined it deliberately, because a
 * filter silently ignored makes the results look like a smaller answer rather than a different
 * question. So the panel refuses rather than showing the whole instance under a heading that says
 * otherwise, and points at the search that can honestly be run instead.
 *
 * **Only when the platform is what would answer.** A type with its own `search` is reading something
 * this machine holds — a document's text, a page of a PDF — and none of that involves the index.
 *
 * Removed when the local copy becomes a database that can walk a subtree (ADR 0061).
 */
const cannotScope = computed(() => answeringOffline.value && instance.value?.impl.search === undefined);

/**
 * What to say when there is nothing, which is not always "nothing matched".
 *
 * A provider gets to answer, because for some types an empty result means something else entirely: a
 * PDF that is a scan has no text layer, so every search in it comes back empty and the shell's own
 * wording would be a wrong conclusion rather than a short one.
 */
const emptyMessage = computed(() => {
    const provided = instance.value?.impl.emptyMessage?.(instance.value.ctx);
    return provided ?? "Nothing here matches.";
});

/** Whether this hit's own type draws its own row, or the shell draws it. Asked per hit, not per panel. */
function drawnByPlugin(hit: ContainerSearchHit): boolean {
    return containerTypeFor(hit.type)?.impl.renderHit !== undefined && instance.value !== undefined;
}

const scroller = computed(() => {
    const element = resultsArea.value?.$el as HTMLElement | undefined;
    return (element?.querySelector("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? null;
});

useIntersectionObserver(
    sentinel,
    ([entry]) => {
        if (entry?.isIntersecting) {
            panel.value.loadMore();
        }
    },
    { root: scroller, rootMargin: "400px" }
);

/**
 * What the header says about the answer.
 *
 * `hasMore` is a page boundary rather than a total — the API deliberately does not count, because
 * counting means resolving the ACL for every row in the index, and a provider streaming from a mirror
 * has no more idea than that — so the number is suffixed rather than stated exactly.
 */
const summary = computed(() => {
    if (status.value === "loading" && hits.value.length === 0) {
        return "Searching…";
    }
    if (status.value === "idle") {
        return "";
    }
    const count = hits.value.length;
    if (count === 0) {
        return status.value === "ready" ? "No results" : "";
    }
    return `${count}${hasMore.value ? "+" : ""} ${count === 1 ? "result" : "results"}`;
});

/** Takes the caret and selects what is there — see `focusRequest` on why this is a counter. */
watch(
    () => panel.value.focusRequest.value,
    async () => {
        await nextTick();
        const input = box.value?.$el as HTMLInputElement | undefined;
        input?.focus({ preventScroll: true });
        input?.select();
    },
    { immediate: true }
);

function move(delta: number): void {
    const count = hits.value.length;
    if (count === 0) {
        return;
    }
    const next = panel.value.cursor.value + delta;
    // Wraps, because a list reached by keyboard with no wrap has two dead ends and a person who
    // holds the key finds both of them.
    panel.value.cursor.value = ((next % count) + count) % count;
    void nextTick(() => {
        root.value?.querySelector("[data-active=true]")?.scrollIntoView({ block: "nearest" });
    });
}

/**
 * Enter with nothing selected takes the top hit, which is the one the ranking is most sure of.
 *
 * `openSearchHit`, so that one door decides what activating a hit means wherever it was clicked. It
 * tries this view first — a hit naming a place *inside* what is already on screen is revealed in
 * place rather than opening a second copy of it — and otherwise resolves capture (ADR 0060) exactly
 * as the palette does.
 */
function activate(index = panel.value.cursor.value): void {
    const hit = hits.value[index] ?? hits.value[0];
    if (hit) {
        void openSearchHit(hit, { viewKey: props.viewKey });
    }
}

function close(): void {
    closeContainerSearch(props.viewKey);
    // Hand the caret back to whatever the pane is showing. A container is in a shadow root, so the
    // best available move is its host element; a type that wants better takes focus in `reveal`.
    const pane = root.value?.closest("[data-testid=layout-pane]");
    (pane?.querySelector("[data-testid=layout-instance][data-visible]") as HTMLElement | null)?.focus({
        preventScroll: true
    });
}

function onKeydown(event: KeyboardEvent): void {
    switch (event.key) {
        case "ArrowDown":
            move(1);
            break;
        case "ArrowUp":
            move(-1);
            break;
        case "Enter":
            activate();
            break;
        case "Escape":
            close();
            break;
        default:
            return;
    }
    event.preventDefault();
}
</script>

<template>
    <div
        ref="root"
        class="flex h-full min-h-0 flex-col border-l border-border bg-background"
        :style="{ width: `${searchPanelWidth}px` }"
        data-testid="container-search"
        :data-container-id="containerId"
        :data-source="panel.source.value"
        @keydown="onKeydown"
    >
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-2 py-2">
            <Search class="size-4 shrink-0 text-muted-foreground" />
            <Input
                ref="box"
                v-model="term"
                type="search"
                class="h-8 border-0 shadow-none focus-visible:ring-0"
                placeholder="Find in this container"
                aria-label="Find in this container"
                data-testid="container-search-input"
            />
            <Button
                variant="ghost"
                size="icon"
                class="size-7 shrink-0"
                aria-label="Close the search"
                data-tip="Close the search"
                data-testid="container-search-close"
                @click="close"
            >
                <X class="size-4" />
            </Button>
        </div>

        <p
            v-if="summary"
            class="shrink-0 px-3 py-1.5 text-xs text-muted-foreground"
            data-testid="container-search-summary"
        >
            {{ summary }}
        </p>

        <ScrollArea ref="resultsArea" class="min-h-0 flex-1">
            <div class="flex flex-col gap-2 px-2 pb-6">
                <!--
                    The one state this panel has that no other search surface has: the question it asks
                    cannot be asked at all right now. See `cannotScope`.
                -->
                <div
                    v-if="cannotScope"
                    class="rounded-md border border-border p-3 text-xs text-muted-foreground"
                    data-testid="container-search-offline"
                >
                    <p>This machine is answering, and it cannot search inside one container yet.</p>
                    <Button variant="outline" size="sm" class="mt-2" @click="openPalette(term)">
                        Search everything instead
                    </Button>
                </div>

                <p
                    v-else-if="error"
                    class="rounded-md border border-destructive/40 p-3 text-sm text-destructive"
                    data-testid="container-search-error"
                >
                    {{ error }}
                </p>

                <ul v-else class="flex flex-col gap-1" data-testid="container-search-results">
                    <li v-for="(hit, index) in hits" :key="hit.id">
                        <button
                            type="button"
                            class="flex w-full items-start gap-2 rounded-md border border-transparent px-2 py-1.5 text-left hover:border-border hover:bg-accent/50 data-[active=true]:border-border data-[active=true]:bg-accent"
                            data-testid="container-search-hit"
                            :data-active="index === panel.cursor.value"
                            @click="activate(index)"
                        >
                            <!-- Drawn by whoever declared this hit's type, in a shadow root of its own. -->
                            <PluginHitRow v-if="drawnByPlugin(hit)" :hit="hit" :ctx="instance!.ctx" />
                            <SearchHitRow v-else :hit="hit" show-snippet stacked :relative-to="containerId" />
                        </button>
                    </li>
                </ul>

                <!-- The next page, asked for by arriving at it. `StartPage` explains the sentinel. -->
                <div
                    v-if="hasMore && !cannotScope"
                    ref="sentinel"
                    class="flex justify-center py-3 text-xs text-muted-foreground"
                    data-testid="container-search-more"
                >
                    <Loader2 v-if="loadingMore" class="size-4 animate-spin" />
                </div>

                <p
                    v-if="!cannotScope && status === 'ready' && hits.length === 0"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                    data-testid="container-search-empty"
                >
                    {{ emptyMessage }}
                </p>
            </div>
        </ScrollArea>
    </div>
</template>

<style scoped>
/*
 * `type="search"` is the honest element and Chromium draws its own clear button inside it — which
 * lands immediately beside this panel's close button, so the header showed two crosses that did two
 * different things. The field is cleared by selecting and typing, which is what Mod+F already does.
 */
input::-webkit-search-cancel-button {
    display: none;
}
</style>
