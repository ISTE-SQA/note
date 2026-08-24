<script setup lang="ts">
import ChatToolbar from "../components/ChatToolbar.vue";
import ChatView from "../components/ChatView.vue";
import type { ContainerContext } from "@note/plugin-api";

/**
 * A chat as a **tab**, which since §8.1 grew up is the only way the agent is ever shown.
 *
 * `full` is the interesting mode. In `embed` a chat is quoted inside somebody else's document, where
 * a composer would be wrong: you are reading a conversation there, not having one, so it renders the
 * transcript and stops. That is the container contract's three modes (§5) applied to a type whose
 * "content" happens to be a dialogue — and it is why the toolbar is drawn here rather than inside
 * `ChatView`, which both modes share.
 *
 * An embed draws no header of its own. The platform captions every embedded container with its title,
 * its type and where it lives, and that strip is a button that opens it — so a second line underneath
 * saying the title again was the same fact twice, in two typefaces, the lower one doing nothing.
 */
const props = defineProps<{ ctx: ContainerContext }>();

/**
 * No drop target of its own, deliberately. The only part of this component `ChatView` does not already
 * cover is the toolbar strip, and that strip lies inside the pane's split band (`EditorPane`'s
 * `splitBand`, 8% of the height against a toolbar around 36px tall) — so a drag there is the pane's
 * "split upwards", and a handler here would never see one.
 */
</script>

<template>
    <div class="relative flex h-full min-h-0 flex-col bg-background" data-testid="chat-container">
        <ChatToolbar v-if="props.ctx.mode !== 'embed'" :chat-id="props.ctx.containerId" />
        <ChatView
            :chat-id="props.ctx.containerId"
            :readonly="props.ctx.mode === 'embed'"
            :view="props.ctx.view"
            class="min-h-0 flex-1"
        />
    </div>
</template>
