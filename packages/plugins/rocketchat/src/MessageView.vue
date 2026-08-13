<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import { readMessage, whenLabel } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * One message on its own — what a search hit opens, and what an embed of one in a document is.
 *
 * It says who and when, because out of the channel it has lost both: in the conversation the run of
 * messages above it supplies that context, and here there is nothing above it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));
</script>

<template>
    <article class="chat-single" data-slot="chat-message">
        <p class="chat-meta">
            <span class="chat-author">{{ info.authorName || "someone" }}</span>
            <span class="chat-when">{{ whenLabel(info.at) }}</span>
        </p>
        <MessageBody :ctx="ctx" :container="ctx.container.value" />
    </article>
</template>
