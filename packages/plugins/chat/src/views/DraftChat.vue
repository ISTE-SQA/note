<script setup lang="ts">
import ChatBlurb from "../components/ChatBlurb.vue";
import ChatComposer from "../components/ChatComposer.vue";
import ChatToolbar from "../components/ChatToolbar.vue";
import { useChatDropTarget } from "../lib/chat-drop.js";
import { agentContext } from "../lib/agent-context.js";
import { agentRequests, draftChatPending, startDraftChat } from "../lib/agent-tab.js";
import { chatSession } from "../lib/state.js";
import type { ViewStateApi } from "@note/plugin-api";
import { computed, nextTick, onMounted, useTemplateRef, watch } from "vue";

/**
 * A conversation that has not started yet (Note.md §8.1): the agent's tab, before its first message.
 *
 * The same blurb and the same composer as a chat with no messages in it, over no container at all.
 * The container is made by the first message — `startDraftChat` — which is why this is a component of
 * its own rather than a mode of `ChatView`. `ChatView` is one conversation, and a draft is not one
 * yet; giving it a nullable chat id would have put `if (chatId)` in front of every line of a component
 * whose whole job is a chat that exists.
 *
 * The model is chosen here and applied to the conversation the moment it is created, so picking one
 * before typing does what it looks like it does.
 */
const props = defineProps<{
    /** The tab this draft is in. The conversation it starts takes this tab's place in the layout. */
    tabId: string;
    /** Whether this is the tab in front, in the pane with the focus — the one the caret belongs to. */
    active?: boolean;
    /** This tab's own state, so a half-typed first message outlives a pane being split. */
    view: ViewStateApi;
}>();

/** Both of these belong to the tab rather than to this component — see `ViewStateApi`. */
const model = props.view.ref<string | null>("model", null);
const composer = useTemplateRef<InstanceType<typeof ChatComposer>>("composer");

const contextCount = computed(() => agentContext().length);

function focusComposer(): void {
    composer.value?.focus();
}

onMounted(() => {
    if (props.active) {
        void nextTick(focusComposer);
    }
});

// Asking for the agent while its tab is already in front means "put the cursor in the box", which is
// what pressing the button a second time is for.
watch(agentRequests, () => {
    if (props.active) {
        void nextTick(focusComposer);
    }
});

/**
 * The first message: the container is made now, the tab switches to it, and the message goes into the
 * session that was seeded by the response. The composer that sent it is unmounted by that switch,
 * which is safe — the text is already on its way, and the conversation it belongs to is what replaces
 * it.
 */
async function send(text: string): Promise<void> {
    const containerId = await startDraftChat();
    if (!containerId) {
        return;
    }
    const session = chatSession(containerId);
    if (model.value) {
        void session.setModel(model.value);
    }
    session.send(text, { context: agentContext({ without: containerId }) });
}

/**
 * A container dropped anywhere on this screen becomes a reference in the box — the same rule a saved
 * conversation follows, and it matters more here: a draft is exactly when somebody has something in
 * hand to ask about, and until now the only live target on the page was the box itself.
 */
const page = useTemplateRef<HTMLElement>("page");
const { dropping, onDragOver, onDrop } = useChatDropTarget(page, (containerId) =>
    composer.value?.insertReference(containerId)
);

defineExpose({ focusComposer });
</script>

<template>
    <div
        class="relative flex h-full min-h-0 flex-col bg-background"
        data-testid="chat-draft"
        ref="page"
        :data-note-dropping="dropping || undefined"
        @dragover="onDragOver"
        @drop="onDrop"
    >
        <ChatToolbar />

        <!-- Vertically centred, the way an empty chat is everywhere else: the box is the whole
             screen's business, and pinning it to the bottom edge of an empty pane only puts the one
             thing to do as far from the eye as the window allows. -->
        <div class="min-h-0 flex-1 overflow-hidden">
            <div class="mx-auto flex h-full w-full max-w-3xl flex-col justify-center gap-6 px-4 py-8">
                <ChatBlurb />
                <!-- `requires-server`: a draft has no chat behind it yet, and making one is an HTTP call whose
                     result this view immediately switches the tab to. See the prop. -->
                <ChatComposer
                    ref="composer"
                    v-model:model="model"
                    requires-server
                    :view="view"
                    :busy="false"
                    :pending="draftChatPending"
                    :context-count="contextCount"
                    :docked="false"
                    @send="send"
                />
            </div>
        </div>
    </div>
</template>
