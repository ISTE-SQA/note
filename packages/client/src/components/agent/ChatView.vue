<script setup lang="ts">
import ChatComposer from "@/components/agent/ChatComposer.vue";
import ChatMessage from "@/components/agent/ChatMessage.vue";
import { openContainer } from "@/components/search/navigate";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { chatSession } from "@/state/agent";
import { activeGroup } from "@/state/layout";
import { leaves } from "@/lib/layout-tree";
import { Bot, GitBranch } from "@lucide/vue";
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from "vue";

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
}>();

const session = computed(() => chatSession(props.chatId));

const viewport = useTemplateRef<HTMLElement>("viewport");
const composer = useTemplateRef<InstanceType<typeof ChatComposer>>("composer");
/** Whether the reader is at the end. Follow the stream only while this is true. */
const atBottom = ref(true);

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

/**
 * The containers this view group has open (§8.1). Read at send time rather than held, because tabs
 * open and close between turns and the context of a question is what was on screen when it was asked.
 */
function currentContext(): string[] {
    const layout = activeGroup.value?.layout;
    if (!layout) {
        return [];
    }
    const ids = leaves(layout)
        .flatMap((pane) => pane.tabs.map((tab) => tab.containerId))
        // A chat asking about itself is a loop with nothing in it.
        .filter((id) => id !== props.chatId);
    return [...new Set(ids)];
}

const contextCount = computed(() => currentContext().length);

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
        await openContainer(forked);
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

defineExpose({
    focusComposer: () => composer.value?.focus()
});
</script>

<template>
    <div class="flex h-full min-h-0 flex-col" data-testid="chat-view">
        <div ref="viewport" class="min-h-0 flex-1">
            <ScrollArea class="h-full" @scroll.capture="onScroll">
                <div class="mx-auto flex w-full max-w-3xl flex-col gap-4 p-3">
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
                        @click="openContainer(session.chat.value.forkOf.containerId)"
                    >
                        <GitBranch class="size-3" />
                        Forked from “{{ session.chat.value.forkOf.title }}”
                    </button>

                    <ChatMessage
                        v-for="turn in session.turns.value"
                        :key="turn.node.id"
                        :turn="turn"
                        :busy="session.streaming.value"
                        @edit="session.edit"
                        @retry="session.retry"
                        @fork="fork"
                        @switch-version="session.switchVersion"
                        @stop="session.abort"
                        @finalize="session.finalize"
                    />

                    <div
                        v-if="!session.loading.value && session.turns.value.length === 0"
                        class="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground"
                    >
                        <Bot class="size-6" />
                        <p class="max-w-xs">
                            Ask about anything in your containers. The agent can search them, read them, and write new
                            ones — as you, with your permissions.
                        </p>
                    </div>
                </div>
            </ScrollArea>
        </div>

        <ChatComposer
            v-if="!readonly"
            ref="composer"
            v-model:model="model"
            :busy="session.streaming.value"
            :context-count="contextCount"
            @send="send"
            @stop="session.abort"
        />
    </div>
</template>
