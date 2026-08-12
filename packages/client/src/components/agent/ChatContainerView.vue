<script setup lang="ts">
import ChatView from "@/components/agent/ChatView.vue";
import type { RenderMode } from "@note/protocol";
import { computed } from "vue";
import { containersById } from "@/state/containers";

/**
 * A chat as a **tab** — the same conversation the panel shows, with the room to read it.
 *
 * `full` is the interesting mode. In `embed` a chat is quoted inside somebody else's document, where
 * a composer would be wrong: you are reading a conversation there, not having one, so it renders the
 * transcript and stops. That is the container contract's three modes (§5) applied to a type whose
 * "content" happens to be a dialogue.
 */
const props = defineProps<{ containerId: string; mode: RenderMode }>();

const title = computed(() => containersById.get(props.containerId)?.title ?? "Chat");
</script>

<template>
    <div class="flex h-full min-h-0 flex-col bg-background" data-testid="chat-container">
        <header v-if="mode === 'embed'" class="border-b px-3 py-1.5 text-xs text-muted-foreground">
            {{ title }}
        </header>
        <ChatView :chat-id="containerId" :readonly="mode === 'embed'" class="min-h-0 flex-1" />
    </div>
</template>
