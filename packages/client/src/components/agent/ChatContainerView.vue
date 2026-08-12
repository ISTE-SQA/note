<script setup lang="ts">
import ChatToolbar from "@/components/agent/ChatToolbar.vue";
import ChatView from "@/components/agent/ChatView.vue";
import type { RenderMode } from "@note/protocol";
import { computed } from "vue";
import { containersById } from "@/state/containers";

/**
 * A chat as a **tab**, which since §8.1 grew up is the only way the agent is ever shown.
 *
 * `full` is the interesting mode. In `embed` a chat is quoted inside somebody else's document, where
 * a composer would be wrong: you are reading a conversation there, not having one, so it renders the
 * transcript and stops. That is the container contract's three modes (§5) applied to a type whose
 * "content" happens to be a dialogue — and it is why the toolbar is drawn here rather than inside
 * `ChatView`, which both modes share.
 */
const props = defineProps<{ containerId: string; mode: RenderMode }>();

const title = computed(() => containersById.get(props.containerId)?.title ?? "Chat");
</script>

<template>
    <div class="relative flex h-full min-h-0 flex-col bg-background" data-testid="chat-container">
        <header v-if="mode === 'embed'" class="border-b px-3 py-1.5 text-xs text-muted-foreground">
            {{ title }}
        </header>
        <ChatToolbar v-else />
        <ChatView :chat-id="containerId" :readonly="mode === 'embed'" class="min-h-0 flex-1" />
    </div>
</template>
