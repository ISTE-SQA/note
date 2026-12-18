<script setup lang="ts">
import ChatBlurb from "./ChatBlurb.vue";
import ChatComposer from "./ChatComposer.vue";
import ChatMessage from "./ChatMessage.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { useChatDropTarget } from "../lib/chat-drop.js";
import { Skeleton } from "@note/ui/skeleton";
import { agentContext } from "../lib/agent-context.js";
import { agentRequests } from "../lib/agent-tab.js";
import { chatSession } from "../lib/state.js";
import { approvalsFor } from "../lib/approvals.js";
import { loadMessageBodies } from "../lib/message-documents.js";
import { platform } from "../lib/context.js";
import type { ViewStateApi } from "@note/plugin-api";
import { MarkdownView } from "@note/editor-document/render";
import { ChevronDown, Clock, GitBranch } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";

/**
 * One conversation, whole: the timeline and the composer.
 *
 * The same component serves the agent panel and a chat opened as a tab, because they are two views of
 * one thing and a second implementation would be a second set of bugs. What differs is only width,
 * which the layout decides, and the header, which the panel draws around this.
 *
 * Scrolling follows the answer while it is being written, but only if the reader was already at the
 * bottom — scrolling up to re-read something and being yanked back down by the next token is the
 * single most irritating thing a chat can do.
 */
const props = defineProps<{
    chatId: string;
    /** A quoted conversation rather than one you are having — see `ChatContainerView`'s embed mode. */
    readonly?: boolean;
    /** The view this conversation is open in; what the composer keeps its draft under. */
    view?: ViewStateApi;
}>();

const session = computed(() => chatSession(props.chatId));

/**
 * What this conversation has stopped to ask (ADR 0035), and which turn wears it.
 *
 * There is at most one turn in flight per chat, so the parked one is the turn that is `awaiting` —
 * a fact about the conversation rather than about a message, which is why it is decided here and
 * handed down rather than looked up per row.
 */
const approvals = approvalsFor(() => props.chatId);

/**
 * The documents the messages were written into (ADR 0009), read in one request for the whole
 * conversation.
 *
 * The transcript renders the *page*, not the row it was written from, because the two come apart the
 * moment a table is imported into the message or somebody corrects their own copy. Read here rather
 * than per message: forty messages would otherwise be forty round trips to draw one screen, which is
 * exactly what `getContents` exists to avoid.
 */
watch(
    () => session.value.turns.value.map((turn) => turn.node.containerId).join(","),
    () => void loadMessageBodies(session.value.turns.value.map((turn) => turn.node.containerId)),
    { immediate: true }
);

/**
 * Whether the summary of what was compacted away is expanded (ADR 0050).
 *
 * Collapsed by default and *present* by default: a conversation whose first half was quietly dropped
 * is one whose later answers cannot be understood, and a paragraph at the top of the timeline is the
 * cheapest way to say "this is what came before" without pretending the messages are still there.
 */
const showSummary = ref(false);

const viewport = useTemplateRef<HTMLElement>("viewport");
const composer = useTemplateRef<InstanceType<typeof ChatComposer>>("composer");
/** Whether the reader is at the end. Follow the stream only while this is true. */
const atBottom = ref(true);

// --- dropping a container into the conversation -------------------------------------------------

/**
 * A container dropped anywhere in a chat becomes a **reference in the composer** (ADR 0012).
 *
 * Anywhere, not only on the box: a drop on the transcript is still "I want to ask about this", and
 * the only place a question can go is the composer. The alternative — a dead zone over most of the
 * pane — is the kind of thing that teaches people the gesture does not work.
 *
 * Never an embed and never a move, whatever modifier is held. A message is a record of what was said;
 * an embed in one would say something different the next time it was read, and a move would take a
 * container out of somebody's tree as a side effect of asking a question about it.
 */
function insertReference(containerId: string): void {
    composer.value?.insertReference(containerId);
}

const page = useTemplateRef<HTMLElement>("page");
const { dropping, onDragOver, onDrop } = useChatDropTarget(page, insertReference, () => props.readonly === true);

onMounted(() => {
    void session.value.load().then(() => scrollToEnd());
});

watch(
    () => props.chatId,
    () => {
        atBottom.value = true;
        void session.value.load().then(() => scrollToEnd());
    }
);

/** The containers this view group has open, minus this conversation itself. */
function currentContext(): string[] {
    return agentContext({ without: props.chatId });
}

const contextCount = computed(() => currentContext().length);

/**
 * Nothing has been said here yet — a conversation that exists but is blank, which is what "new chat"
 * leaves behind when it reuses a container, and what a fresh one looks like for the moment before the
 * first answer. The loading state is not empty: a transcript on its way is not an absent one, and
 * flashing the centred box on the way in would move the composer under the reader's hands.
 */
const empty = computed(() => !session.value.loading.value && session.value.turns.value.length === 0);

const model = computed({
    get: () => session.value.chat.value?.model ?? null,
    set: (value: string | null) => void session.value.setModel(value)
});

function send(text: string): void {
    session.value.send(text, { context: currentContext() });
    void nextTick(() => scrollToEnd(true));
}

async function fork(nodeId: string): Promise<void> {
    const forked = await session.value.fork(nodeId);
    if (forked) {
        // The fork is a container of its own, so opening it is the ordinary "open a container" —
        // which also means it lands wherever the user's layout says chats land.
        await platform().ui.open(forked, { permanent: true });
    }
}

function onScroll(event: Event): void {
    const element = event.target as HTMLElement;
    atBottom.value = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

function scrollToEnd(force = false): void {
    if (!force && !atBottom.value) {
        return;
    }
    const element = viewport.value?.querySelector("[data-slot=scroll-area-viewport]");
    if (element) {
        element.scrollTop = element.scrollHeight;
    }
}

// Every change to the visible conversation — a token, a tool row, a version switch — may have made it
// taller. `flush: post` so the measurement happens after the DOM has caught up.
watch(
    () => session.value.turns.value,
    () => scrollToEnd(),
    { deep: true, flush: "post" }
);

/**
 * Follows the transcript growing for reasons `turns` does not see — still only while the reader is at
 * the end.
 *
 * Reported as "a request is only half scrolled into view". A turn says it parked, which scrolls, and
 * its question arrives a moment later on a frame of its own (or from the refetch), replacing one
 * line of "Waiting for you to answer" with a card three times as tall. Nothing in `turns` changed,
 * so nothing scrolled, and the buttons were below the fold. A message body loaded after the first
 * draw, a code block highlighted late and the composer growing do the same. So the content and the
 * viewport are watched for size rather than every source of height being listed here.
 */
const content = useTemplateRef<HTMLElement>("content");
const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => scrollToEnd());
watch([content, viewport], (now, before) => {
    for (const element of before ?? []) {
        if (element) {
            resized?.unobserve(element);
        }
    }
    for (const element of now) {
        if (element) {
            resized?.observe(element);
        }
    }
});
onBeforeUnmount(() => resized?.disconnect());

function focusComposer(): void {
    composer.value?.focus();
}

/**
 * Asking for the agent while its tab is already in front means "put the cursor in the box" — but only
 * for the conversation that *is* the agent's tab. The same component renders a fork opened in a pane
 * of its own and a chat quoted in a document, and neither should grab the caret because somebody
 * pressed the button in the corner. `openAgent` brings that tab to the front before it asks, so this
 * is a check on identity rather than on visibility.
 */
watch(agentRequests, () => {
    if (platform().ui.views.tab("chat").value?.containerId === props.chatId) {
        void nextTick(focusComposer);
    }
});

defineExpose({ focusComposer });
</script>

<template>
    <div
        class="flex h-full min-h-0 flex-col"
        data-testid="chat-view"
        ref="page"
        :data-note-dropping="dropping || undefined"
        @dragover="onDragOver"
        @drop="onDrop"
    >
        <div v-if="!empty" ref="viewport" class="min-h-0 flex-1">
            <ScrollArea class="h-full" @scroll.capture="onScroll">
                <!-- No strip reserved for the toolbar: it is a row above this scroller now
                     (`ChatToolbar`), because a reserve made of padding scrolls away with the messages. -->
                <div ref="content" class="mx-auto flex w-full max-w-3xl flex-col gap-4 p-3">
                    <template v-if="session.loading.value && session.turns.value.length === 0">
                        <Skeleton class="h-8 w-2/3 self-end" />
                        <Skeleton class="h-24 w-full" />
                    </template>

                    <!-- Where a forked conversation came from. Drawn at the top rather than at the
                         branch point: everything above the fork is inherited, and the reader's
                         question is "where did this come from", not "which line was copied". -->
                    <button
                        v-if="session.chat.value?.forkOf"
                        type="button"
                        class="flex items-center gap-1.5 self-center rounded-full border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent"
                        data-testid="chat-fork-notice"
                        @click="platform().ui.open(session.chat.value.forkOf.containerId)"
                    >
                        <GitBranch class="size-3" />
                        Forked from “{{ session.chat.value.forkOf.title }}”
                    </button>

                    <!-- What was said before the oldest message still on screen. The transcript keeps
                         every word; this is what the *model* is given in their place. -->
                    <div v-if="session.chat.value?.summary" class="flex flex-col gap-1.5 self-stretch">
                        <button
                            type="button"
                            class="flex items-center gap-1.5 self-center rounded-full border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent"
                            data-testid="chat-summary-toggle"
                            :aria-expanded="showSummary"
                            @click="showSummary = !showSummary"
                        >
                            <ChevronDown class="size-3 transition-transform" :class="showSummary ? '' : '-rotate-90'" />
                            Earlier in this conversation, summarised
                        </button>
                        <p
                            v-if="showSummary"
                            class="text-muted-foreground rounded-md border border-dashed px-3 py-2 text-xs whitespace-pre-wrap"
                            data-testid="chat-summary"
                        >
                            {{ session.chat.value.summary }}
                        </p>
                    </div>

                    <ChatMessage
                        v-for="turn in session.turns.value"
                        :key="turn.node.id"
                        :turn="turn"
                        :busy="session.streaming.value"
                        :unsent="turn.node.id === session.waitingFor.value"
                        :approvals="turn.node.status === 'awaiting' ? approvals : []"
                        @edit="session.edit"
                        @retry="session.retry"
                        @fork="fork"
                        @switch-version="session.switchVersion"
                        @finalize="session.finalize"
                    />

                    <!-- Written while the turn runs and not read by it yet. It moves onto the rail
                         when the agent reads it, or becomes the next prompt if the turn ends first. -->
                    <div
                        v-for="entry in session.steering.value"
                        :key="entry.id"
                        class="flex flex-col items-end gap-1"
                        data-testid="chat-steer-pending"
                    >
                        <div
                            class="max-w-[85%] rounded-2xl rounded-br-sm bg-secondary px-3 py-2 text-sm text-secondary-foreground opacity-70"
                        >
                            <MarkdownView :source="entry.text" />
                        </div>
                        <div class="flex items-center gap-1 text-xs text-muted-foreground">
                            <Clock class="size-3" />
                            The agent reads this at its next step
                        </div>
                    </div>
                </div>
            </ScrollArea>
        </div>

        <ChatComposer
            v-if="!readonly && !empty"
            ref="composer"
            v-model:model="model"
            :view="view"
            :busy="session.streaming.value"
            :pending="session.unsent.value !== undefined"
            :context-count="contextCount"
            @send="send"
            @stop="session.abort"
        />

        <!-- Nothing said yet: the blurb and the box, in the middle of the pane rather than pinned to
             its bottom edge. Identical to a draft's screen, because a conversation with no messages
             and one that has no container yet are the same thing to look at. -->
        <div v-if="empty" class="min-h-0 flex-1 overflow-hidden">
            <div class="mx-auto flex h-full w-full max-w-3xl flex-col justify-center gap-6 px-4 py-8">
                <ChatBlurb />
                <ChatComposer
                    v-if="!readonly"
                    ref="composer"
                    v-model:model="model"
                    :view="view"
                    :busy="session.streaming.value"
                    :pending="session.unsent.value !== undefined"
                    :context-count="contextCount"
                    :docked="false"
                    @send="send"
                    @stop="session.abort"
                />
            </div>
        </div>
    </div>
</template>
