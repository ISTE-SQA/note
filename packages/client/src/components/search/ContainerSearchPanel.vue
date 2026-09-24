<script setup lang="ts">
import { openSearchHit } from "@/components/search/navigate";
import PluginHitRow from "@/components/search/PluginHitRow.vue";
import SearchFilters from "@/components/search/SearchFilters.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { rowContextFor } from "@/components/search/rows";
import { answeringOffline } from "@/lib/api";
import { containerInstance } from "@/state/container-instances";
import { closeContainerSearch, containerSearchPanel, resolveScopes, searchPanelWidth } from "@/state/container-search";
import { ScrollArea } from "@note/ui/scroll-area";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import type { ContainerSearchHit, HitRowContext } from "@note/plugin-api";
import { useIntersectionObserver } from "@vueuse/core";
import { CloudOff, Loader2, Search, X } from "@lucide/vue";
import { computed, nextTick, useTemplateRef, watch, type ComponentPublicInstance } from "vue";

/**
 * `Ctrl+F` inside a container: the panel beside it, and what is found inside (ADR 0059).
 *
 * The shell draws all of this — the box, the count, the paging, the keyboard — because none of it
 * differs by container type. What does is the type's: **where** to look (`searchContext`, ADR 0113),
 * which hits come back (`search`), how a row is drawn (`renderHit`), what clicking one does
 * (`reveal`) and what stays lit while the query lives (`markHits`). Each has a platform default,
 * which is why the panel works in every container whether or not its plugin has ever heard of it.
 *
 * **A list of sections, one per scope.** A type that names none gets one, and one section is drawn
 * with no heading and an infinite scroller — which is this panel exactly as it was before scopes
 * existed, and is still what a document, a folder and a drawing see.
 */
/**
 * `screen` is the phone's (`MobileSearchDialog`): the panel fills a full-screen dialog instead of
 * standing beside the container, and opening a hit closes it, because the dialog covers the place the
 * hit is revealed in.
 */
const props = defineProps<{ viewKey: string; containerId: string; screen?: boolean }>();

const panel = computed(() => containerSearchPanel(props.viewKey, props.containerId));

const term = computed({
    get: () => panel.value.term.value,
    set: (value: string) => {
        panel.value.term.value = value;
    }
});

const hits = computed(() => panel.value.hits.value);
const sections = computed(() => panel.value.sections.value);

/**
 * A heading over each section, once there is more than one of them.
 *
 * A lone section is the container the panel is attached to, whose name is in the tab strip and whose
 * pane the panel is bolted to — a heading there would be the panel repeating its own subject.
 */
const headed = computed(() => sections.value.length > 1);

/**
 * Where each section starts in the flattened list.
 *
 * The keyboard walks one list and `activate` indexes one list, because the reader sees one list —
 * sections are headings over it, not four lists that each have a cursor.
 */
const offsets = computed(() => {
    let at = 0;
    return sections.value.map((section) => {
        const start = at;
        at += section.hits.value.length;
        return start;
    });
});

/**
 * Which containers are being asked about, and who answers each (ADR 0113).
 *
 * Read here as well as in the runner because two things above the results depend on it before the
 * first run has happened — whether the filters mean anything, and whether "this machine" is what is
 * answering.
 */
const scopes = computed(() => resolveScopes(props.viewKey, props.containerId));

/** Whether any section is the platform's, which is the same question as "is anything being indexed". */
const asksTheIndex = computed(() => scopes.value.some((scope) => !scope.answeredHere));
const status = computed(() => panel.value.status.value);
const error = computed(() => panel.value.error.value);
const hasMore = computed(() => panel.value.hasMore.value);
/** Whether the *last* section has another page, which is the one the scroller's sentinel asks for. */
const lastHasMore = computed(() => sections.value[sections.value.length - 1]?.hasMore.value === true);
const loadingMore = computed(() => panel.value.loadingMore.value);
/** Two things the upstream half of a search can say beyond its hits — see `container-search.ts`. */
const upstreamTruncated = computed(() => panel.value.upstreamTruncated.value);
const upstreamFailed = computed(() => panel.value.upstreamFailed.value);
const upstreamSkipped = computed(() => panel.value.upstreamSkipped.value);
const upstreamForbidden = computed(() => panel.value.upstreamForbidden.value);

/**
 * What to call the system this container mirrors, in the notes about what it could not answer.
 *
 * There is no longer a heading over its results, and there is no longer a second section for them to
 * head. Two sections said something the code could not back up: the upstream is asked about *its*
 * world and answers about all of it, mirrored or not, so a message that had already been copied here
 * sat under "Only on Rocket.Chat" — and stayed there after being imported, because importing it
 * changed nothing the next search could see. The results are one list, and `already` (ADR 0062) is
 * what stops the same thing appearing in it twice.
 */
const upstreamName = computed(() => panel.value.upstreamSource.value || "the server this mirrors");

const box = useTemplateRef<ComponentPublicInstance>("box");
const resultsArea = useTemplateRef<ComponentPublicInstance>("resultsArea");
const sentinel = useTemplateRef<HTMLElement>("sentinel");
const root = useTemplateRef<HTMLElement>("root");

/** The instance mounted in this view, which is what answers `search`, `reveal` and draws the rows. */
const instance = computed(() => containerInstance(props.viewKey));

/**
 * Whether this machine is answering, which is worth saying and is no longer worth refusing over.
 *
 * The panel used to put a refusal here instead. Offline the index was FTS5 over a flat set of cached
 * responses with no tree in it, so a subtree filter could not be answered at all — and a filter
 * silently ignored makes results look like a smaller answer rather than a different question, so the
 * honest move was to decline and point at the palette. ADR 0061 made the local copy a database with a
 * `container` table, and the walk is now the same recursive one the server does.
 *
 * What stays is the label. What is *here* is still less than what is on the server, so "nothing
 * matches" means something narrower than it does online and the reader has to know which they are
 * looking at.
 *
 * **Only when the platform is what would answer.** A type answering a scope itself is reading
 * something this machine holds anyway — a document's text, a page of a PDF — and never involved the
 * index; a panel whose scopes are all its own is not searching this machine's copy of anything.
 */
const searchingThisMachine = computed(() => answeringOffline.value && asksTheIndex.value);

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

/**
 * Whether the filters are worth drawing, which is the same question as "who is answering".
 *
 * A type with its own `search` (ADR 0059) is handed a query and a limit and nothing else — a
 * document's find-in-view has no idea what a container type is, and no date to filter by. Drawing
 * pills above it would be three controls that quietly do nothing, which is worse than not offering
 * them: a filter that is ignored makes a result list look like a smaller answer rather than a
 * different question.
 *
 * Asked of the scopes rather than of `panel.source`, so the pills do not appear for one frame before
 * the first search says who answered. Offered as soon as **one** section is the index's: in a mail
 * account the places inside the open mail ignore a type filter and the four thousand mails under it
 * do not, and the answer for the panel is the second one.
 */
const canFilter = computed(() => asksTheIndex.value);

/**
 * The context this hit's own row should be drawn with, or nothing when the shell draws it.
 *
 * Shared with the palette and the start page (`rows.ts`), so one chat message looks like one chat
 * message wherever it is listed. The panel passes the mounted instance's context when there is one —
 * a row can then read the *searched* container, which is how a chat row finds the server holding the
 * faces — and falls back to the plugin's own, which is all the other two lists ever have.
 */
function rowContext(hit: ContainerSearchHit): HitRowContext | undefined {
    return rowContextFor(hit, instance.value?.ctx);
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
 * place rather than opening a second copy of it — and otherwise opens through the one door, which
 * resolves capture (ADR 0087) exactly as it does for every other way in.
 */
function activate(index = panel.value.cursor.value): void {
    const hit = hits.value[index] ?? hits.value[0];
    if (hit) {
        // The one you clicked becomes the one you are on, which is what makes a click and an arrow
        // key mean the same thing — and what tells a type painting its own matches (`markHits`,
        // ADR 0113) which of them is now current.
        panel.value.cursor.value = hits.value[index] ? index : 0;
        if (props.screen) {
            closeContainerSearch(props.viewKey);
        }
        void openSearchHit(hit, { viewKey: props.viewKey, query: term.value });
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
        :class="
            screen
                ? 'flex h-full min-h-0 w-full flex-col bg-background'
                : 'flex h-full min-h-0 flex-col border-l border-border bg-background'
        "
        :style="screen ? undefined : { width: `${searchPanelWidth}px` }"
        data-testid="container-search"
        :data-container-id="containerId"
        :data-source="panel.source.value"
        @keydown="onKeydown"
    >
        <!--
            The bar is `--note-head` tall, which is the height of every other pane's top bar in the
            product — the chat rail's, mail's, a listing's. This panel is opened *beside* one of
            those, so the two bars are read as one strip and a three-pixel difference between them
            reads as a misalignment rather than as two decisions.
        -->
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-2 [block-size:var(--note-head,3.25rem)]">
            <!--
                A field that looks like a field.

                It was an `Input` with its border, its shadow and its focus ring taken off again,
                sitting in a bordered row — which is the shell's own header bar, so what the reader saw
                was a bar with a caret in it rather than a search box. Using the component and then
                removing what makes it recognisable is not using the component. The icon goes inside
                it, the way the palette and the start page put theirs.
            -->
            <div class="relative min-w-0 flex-1">
                <Search
                    class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                    ref="box"
                    v-model="term"
                    type="search"
                    class="h-8 pl-8"
                    placeholder="Find in this container"
                    aria-label="Find in this container"
                    data-testid="container-search-input"
                />
            </div>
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

        <!--
            The filters, where they can mean something. Type and date narrow a subtree the platform's
            index is walking; they are not offered where the container answers its own search, because
            it is handed neither.
        -->
        <div v-if="canFilter" class="shrink-0 px-2 pt-2 pb-1.5">
            <SearchFilters
                v-model:types="panel.filters.types"
                v-model:from="panel.filters.from"
                v-model:to="panel.filters.to"
                v-model:created-from="panel.filters.createdFrom"
                v-model:created-to="panel.filters.createdTo"
                :pills="['type', 'changed', 'created']"
            />
        </div>

        <div v-if="summary || searchingThisMachine" class="flex shrink-0 items-center gap-2 px-2 py-1.5 text-xs">
            <p v-if="summary" class="text-muted-foreground" data-testid="container-search-summary">{{ summary }}</p>
            <!--
                Said where the results are rather than in a banner elsewhere, exactly as the palette
                says it: an offline search is over what this machine happens to hold, so "nothing
                matches" means something narrower than usual and the reader has to know.
            -->
            <span
                v-if="searchingThisMachine"
                class="ml-auto flex items-center gap-1 text-muted-foreground"
                data-testid="container-search-offline"
            >
                <CloudOff class="size-3" /> this machine
            </span>
        </div>

        <ScrollArea ref="resultsArea" class="min-h-0 flex-1">
            <div class="flex flex-col gap-2 px-2 pb-6">
                <p
                    v-if="error"
                    class="rounded-md border border-destructive/40 p-3 text-sm text-destructive"
                    data-testid="container-search-error"
                >
                    {{ error }}
                </p>

                <div v-else class="flex flex-col gap-2" data-testid="container-search-results">
                    <!--
                        One block per scope the type named (ADR 0113). A type that named none has one
                        of these, unheaded, which is this list exactly as it was.
                    -->
                    <!--
                        A `template` around the loop because the condition reads the item: Vue
                        evaluates `v-if` before `v-for` on one element, so the two cannot share it.
                    -->
                    <template v-for="(part, block) in sections" :key="`${part.scope.containerId}:${block}`">
                        <!--
                            An empty section is not drawn — a heading over nothing says a place was
                            searched and answers with a gap. Every section empty is the panel's own
                            "nothing matches", below.
                        -->
                        <section
                            v-if="part.hits.value.length > 0 || part.error.value"
                            class="flex flex-col gap-1"
                            data-testid="container-search-section"
                            :data-scope="part.scope.containerId"
                        >
                            <p
                                v-if="headed && part.scope.label"
                                class="px-2 pt-1 text-xs font-medium text-muted-foreground"
                                data-testid="container-search-section-label"
                            >
                                {{ part.scope.label }}
                            </p>

                            <ul class="flex flex-col gap-1">
                                <template v-for="(hit, index) in part.hits.value" :key="hit.id">
                                    <li>
                                        <button
                                            type="button"
                                            class="flex w-full items-start gap-2 rounded-md border border-transparent px-2 py-1.5 text-left hover:border-border hover:bg-accent/50 data-[active=true]:border-border data-[active=true]:bg-accent"
                                            data-testid="container-search-hit"
                                            :data-active="offsets[block]! + index === panel.cursor.value"
                                            @click="activate(offsets[block]! + index)"
                                        >
                                            <!--
                                            Drawn by whoever declared this hit's type, in a shadow root
                                            of its own. `scope` is what makes a row say less here than
                                            it says in the palette (ADR 0064) — and it is **this
                                            section's** container rather than the panel's, so a row
                                            under "#backlog" does not repeat the room it is filed
                                            under while a row under the server still names it.
                                        -->
                                            <PluginHitRow
                                                v-if="rowContext(hit)"
                                                :hit="hit"
                                                :ctx="rowContext(hit)!"
                                                :scope="part.scope.containerId"
                                                :claimed="part.scope.answeredHere"
                                                :query="term"
                                            />
                                            <SearchHitRow
                                                v-else
                                                :hit="hit"
                                                show-snippet
                                                :scope="part.scope.containerId"
                                                :claimed="part.scope.answeredHere"
                                                :query="term"
                                            />
                                        </button>
                                    </li>
                                </template>
                            </ul>

                            <!--
                            One scope failing is that scope's to report: the mail server going away
                            must not take the folder's results off the screen with it.
                        -->
                            <p
                                v-if="part.error.value"
                                class="px-2 text-xs text-destructive"
                                data-testid="container-search-section-error"
                            >
                                {{ part.error.value }}
                            </p>

                            <!--
                            Every section but the last asks for its next page by being asked. The
                            scroller's sentinel belongs to the last one — it sits at the bottom of the
                            list, and filling a section further up would push what the reader is
                            looking at down the screen.
                        -->
                            <button
                                v-if="part.hasMore.value && block < sections.length - 1"
                                type="button"
                                class="mx-2 flex items-center justify-center gap-2 rounded-md border border-border py-1 text-xs text-muted-foreground hover:bg-accent/50"
                                data-testid="container-search-section-more"
                                @click="part.loadMore()"
                            >
                                <Loader2 v-if="part.loadingMore.value" class="size-3 animate-spin" />
                                More in {{ part.scope.label || "this container" }}
                            </button>
                        </section>
                    </template>
                </div>

                <!--
                    What the server this mirrors could not be asked, or could not finish saying
                    (ADR 0062). Under the results rather than over them: the local answer is correct
                    and is what the reader came for, and this is a note about the other half.
                -->
                <p
                    v-if="upstreamFailed"
                    class="rounded-md border border-border px-2 py-2 text-xs text-muted-foreground"
                    data-testid="container-search-upstream-failed"
                >
                    Could not reach {{ upstreamName }}, so these are only what has already been copied into Note.
                </p>
                <p
                    v-else-if="upstreamTruncated"
                    class="px-2 py-1 text-xs text-muted-foreground"
                    data-testid="container-search-upstream-more"
                >
                    There is more on {{ upstreamName }} than fits here — narrow the search to see it.
                </p>
                <p
                    v-else-if="upstreamSkipped"
                    class="px-2 py-1 text-xs text-muted-foreground"
                    data-testid="container-search-upstream-skipped"
                >
                    A date filter is about what is already in Note, so {{ upstreamName }} was not asked.
                </p>
                <p
                    v-else-if="upstreamForbidden"
                    class="px-2 py-1 text-xs text-muted-foreground"
                    data-testid="container-search-upstream-forbidden"
                >
                    Searching the system behind this mirror is off for this Note, so these are only what has already
                    been copied in.
                </p>

                <!--
                    The next page of the **last** section, asked for by arriving at it. `StartPage`
                    explains the sentinel; what is different here is which section it belongs to.
                -->
                <div
                    v-if="lastHasMore"
                    ref="sentinel"
                    class="flex justify-center py-3 text-xs text-muted-foreground"
                    data-testid="container-search-more"
                >
                    <Loader2 v-if="loadingMore" class="size-4 animate-spin" />
                </div>

                <p
                    v-if="status === 'ready' && hits.length === 0"
                    class="px-2 py-6 text-center text-sm text-muted-foreground select-none"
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
