<script setup lang="ts">
import ChatComposer from "@/components/agent/ChatComposer.vue";
import { agentContext } from "@/lib/agent-context";
import { Sparkles } from "@lucide/vue";
import { computed, ref, useTemplateRef } from "vue";

/**
 * A conversation that has not started yet (Note.md §8.1).
 *
 * It is what the agent panel shows before anything has been said: the same blurb and the same composer
 * as a chat with no messages in it, over no container at all. The container is made by the first
 * message — see `state/agent.ts`'s `startPanelChat` — which is why this is a component of its own
 * rather than a mode of `ChatView`. `ChatView` is one conversation, and a draft is not one yet; giving
 * it a nullable chat id would have put `if (chatId)` in front of every line of a component whose whole
 * job is a chat that exists.
 *
 * The model is chosen here and applied to the conversation the moment it is created, so picking one
 * before typing does what it looks like it does.
 */
const emit = defineEmits<{ send: [text: string, model: string | null] }>();

const model = ref<string | null>(null);
const composer = useTemplateRef<InstanceType<typeof ChatComposer>>("composer");

const contextCount = computed(() => agentContext().length);

defineExpose({
    focusComposer: (): void => composer.value?.focus()
});
</script>

<template>
    <div class="flex h-full min-h-0 flex-col" data-testid="chat-draft">
        <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <Sparkles class="size-6 text-muted-foreground" />
            <p class="max-w-xs text-sm text-muted-foreground">
                Ask about anything in your containers. The agent can search them, read them, and write new ones — as
                you, with your permissions.
            </p>
        </div>

        <ChatComposer
            ref="composer"
            v-model:model="model"
            :busy="false"
            :context-count="contextCount"
            @send="emit('send', $event, model)"
        />
    </div>
</template>
