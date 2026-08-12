<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import ModelSelect from "@/components/agent/ModelSelect.vue";
import { openContainer } from "@/components/search/navigate";
import SearchFilters from "@/components/search/SearchFilters.vue";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { agentContext } from "@/lib/agent-context";
import { cn } from "@/lib/utils";
import { chatSession, createChat } from "@/state/agent";
import { openInLayout } from "@/state/layout";
import { createSearchController, ensureContainerTypes } from "@/state/search";
import { consumeSeed, seedFor, type StartMode } from "@/state/start";
import { ArrowUp, Loader2, Search, Sparkles } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";

/**
 * The start page: what a pane shows when it has nothing open, and what the new-tab button opens
 * (Note.md §6.3).
 *
 * It replaced two things at once — the "pick a container in the sidebar" shrug, and the separate
 * `/search` view with its own route, its own URL state and its own back button. Both were a page you
 * had to leave to do anything, which is the wrong shape for the two things people actually start with:
 * finding something, and asking about something.
 *
 * So there are two boxes and no modes to choose between. **The mode follows the focus**: click in the
 * search box and the filters and the live results are underneath it; click in the agent box and it is
 * the composer that opens instead. Nothing is submitted to get results — the search runs as you type,
 * through the same debounced controller the palette uses — and the agent box makes its container out
 * of the first message rather than before it, so a start page that is only looked at leaves nothing
 * behind.
 */
const props = defineProps<{
    /** The pane this page is in: where a hit, or the conversation the agent box starts, opens. */
    paneId: string;
    /** The start tab, when there is one. An empty pane shows this page without a tab of its own. */
    tabId?: string;
    /** Whether to take the caret on arrival. False in a pane that is not the focused one. */
    autofocus?: boolean;
}>();

const mode = ref<StartMode>("search");

// --- search -------------------------------------------------------------------------------------

const controller = createSearchController({ limit: 20 });
const { term, filters, hits, status, error, hasMore, loadingMore } = controller;

const searchBox = useTemplateRef<HTMLInputElement>("searchBox");
const agentBox = useTemplateRef<InstanceType<typeof Textarea>>("agentBox");

onMounted(() => {
    void ensureContainerTypes();
    if (props.autofocus) {
        void nextTick(() => focusBox());
    }
});

onBeforeUnmount(() => {
    controller.dispose();
});

/**
 * A term handed in by whoever opened this page — the palette's "search everything for …", the shell's
 * search command. Consumed on arrival: it says what the page *opens* as, and a box that has been typed
 * into must not snap back to it.
 */
watch(
    () => (props.tabId ? seedFor(props.tabId) : undefined),
    (seed) => {
        if (!seed || !props.tabId) {
            return;
        }
        consumeSeed(props.tabId);
        mode.value = seed.mode;
        if (seed.mode === "search" && seed.term !== undefined) {
            term.value = seed.term;
        }
        void nextTick(() => focusBox());
    },
    { immediate: true }
);

function focusBox(): void {
    if (mode.value === "search") {
        searchBox.value?.focus();
    } else {
        (agentBox.value?.$el as HTMLTextAreaElement | undefined)?.focus();
    }
}

/** Clicking anywhere in a lane is the same as clicking into its box: the mode is where the caret is. */
function choose(next: StartMode): void {
    mode.value = next;
    void nextTick(() => focusBox());
}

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

/** Enter in the search box opens the top hit — the results are already there to be picked from. */
function openFirstHit(): void {
    const first = hits.value[0];
    if (first) {
        void openContainer(first.containerId);
    }
}

// --- the agent ----------------------------------------------------------------------------------

const question = ref("");
const model = ref<string | null>(null);
const starting = ref(false);

const contextCount = computed(() => agentContext().length);
const rows = computed(() => Math.min(8, question.value.split("\n").length));

function onAgentKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void ask();
    }
}

/**
 * The first message of a conversation that does not exist yet (§8.1).
 *
 * The container is made here, the chat opens *in this pane* — taking the start tab's place, the way a
 * browser's new tab page gives way to what you opened from it — and only then is the message sent, into
 * the session the response seeded. A chat is a container like any other, so from this point on it is an
 * ordinary tab: it has a row in the sidebar, a URL, and a place in the search this page also does.
 */
async function ask(): Promise<void> {
    const text = question.value.trim();
    if (!text || starting.value) {
        return;
    }
    starting.value = true;
    try {
        const containerId = await createChat();
        if (!containerId) {
            return;
        }
        question.value = "";
        const session = chatSession(containerId);
        if (model.value) {
            void session.setModel(model.value);
        }
        openInLayout(containerId, { preview: false, paneId: props.paneId });
        session.send(text, { context: agentContext({ without: containerId }) });
    } finally {
        starting.value = false;
    }
}

// --- looks --------------------------------------------------------------------------------------

/**
 * One lane of the box. The active one is on the card's own surface with its accent bar out; the other
 * dims and steps back, rather than disappearing — it is the other half of the offer, not a mode you
 * have to leave.
 */
function lane(active: boolean): string {
    return cn(
        "relative flex items-start gap-3 px-4 transition-[background-color,padding] duration-300 motion-reduce:transition-none",
        active ? "bg-card py-3.5" : "cursor-text bg-muted/40 py-2.5 hover:bg-muted/70"
    );
}

/** The collapsing region under the box. `grid-template-rows` is what makes an auto height animate. */
function drawer(open: boolean): string {
    return cn(
        "grid transition-[grid-template-rows,opacity] duration-300 motion-reduce:transition-none",
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
    );
}
</script>

<template>
    <ScrollArea class="h-full" data-testid="start-page">
        <div class="mx-auto flex w-full max-w-2xl flex-col gap-5 px-6 pt-16 pb-12">
            <div class="flex flex-col items-center gap-2 pb-2">
                <BrandMark class="size-9" />
                <p class="text-sm text-muted-foreground">Find something, or ask about it.</p>
            </div>

            <div
                class="divide-y overflow-hidden rounded-xl border bg-card shadow-xs transition-shadow focus-within:shadow-sm"
            >
                <!-- Search. The mode follows the caret, so focusing the field is all it takes. -->
                <div :class="lane(mode === 'search')" data-testid="start-search-lane" @click="choose('search')">
                    <span
                        class="absolute inset-y-2 left-0 w-[3px] origin-center rounded-full bg-brand transition-transform duration-300 motion-reduce:transition-none"
                        :class="mode === 'search' ? 'scale-y-100' : 'scale-y-0'"
                        aria-hidden="true"
                    />
                    <Search class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <input
                        ref="searchBox"
                        v-model="term"
                        type="text"
                        class="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                        placeholder="Search everything you can read"
                        aria-label="Search everything you can read"
                        data-testid="start-search-input"
                        @focus="mode = 'search'"
                        @keydown.enter.prevent="openFirstHit"
                    />
                    <Loader2
                        v-if="status === 'loading'"
                        class="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground"
                    />
                </div>

                <!-- The agent. No container behind it until the first message goes in (§8.1). -->
                <div :class="lane(mode === 'agent')" data-testid="start-agent-lane" @click="choose('agent')">
                    <span
                        class="absolute inset-y-2 left-0 w-[3px] origin-center rounded-full bg-brand transition-transform duration-300 motion-reduce:transition-none"
                        :class="mode === 'agent' ? 'scale-y-100' : 'scale-y-0'"
                        aria-hidden="true"
                    />
                    <Sparkles class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <Textarea
                        ref="agentBox"
                        v-model="question"
                        :rows="rows"
                        class="max-h-48 min-h-0 min-w-0 flex-1 resize-none border-0 bg-transparent p-0 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
                        placeholder="Ask the agent about your containers"
                        aria-label="Ask the agent about your containers"
                        data-testid="start-agent-input"
                        @focus="mode = 'agent'"
                        @keydown="onAgentKeydown"
                    />
                    <!-- Only once this lane is the one in front: a disabled send button on a box
                         nobody has clicked into is a control offering to do nothing. -->
                    <Button
                        v-if="mode === 'agent'"
                        size="icon-sm"
                        class="shrink-0"
                        aria-label="Ask"
                        :disabled="!question.trim() || starting"
                        data-testid="start-agent-send"
                        @click.stop="ask"
                    >
                        <Loader2 v-if="starting" class="animate-spin" />
                        <ArrowUp v-else />
                    </Button>
                </div>
            </div>

            <!-- What the agent lane brings with it: which model, and what it will be shown. `inert`
                 rather than `hidden`, so a closed drawer keeps its transition and still leaves the tab
                 order — a zero-height overflow is invisible but perfectly focusable. -->
            <div :class="drawer(mode === 'agent')" :inert="mode !== 'agent'">
                <div class="overflow-hidden">
                    <div class="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                        <ModelSelect v-model="model" />
                        <span v-if="contextCount > 0" data-testid="start-agent-context">
                            {{ contextCount }} open container{{ contextCount === 1 ? "" : "s" }} in view
                        </span>
                        <span class="ml-auto">Enter sends · Shift+Enter breaks the line</span>
                    </div>
                </div>
            </div>

            <!-- And what the search lane brings: the filters the palette has no room for, and the
                 results, which arrive without anything being submitted. -->
            <div :class="drawer(mode === 'search')" :inert="mode !== 'search'">
                <div class="flex min-h-0 flex-col gap-4 overflow-hidden">
                    <SearchFilters
                        v-model:types="filters.types"
                        v-model:container-id="filters.containerId"
                        v-model:from="filters.from"
                        v-model:to="filters.to"
                    />

                    <div v-if="summary" class="px-1 text-xs text-muted-foreground">{{ summary }}</div>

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
                        Nothing matches. Quoted phrases, <code>or</code> and a leading <code>-</code> to exclude all
                        work here.
                    </p>
                </div>
            </div>
        </div>
    </ScrollArea>
</template>
