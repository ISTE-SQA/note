<script setup lang="ts">
import MailDraft from "./MailDraft.vue";
import type { ContainerContext } from "@note/plugin-api";

/**
 * A draft opened on its own — from the tree, from search, from a link.
 *
 * Two lines, because the composer is `MailDraft.vue` and takes the draft as a prop: a conversation
 * passes one of its children, and this passes the container it *is*. The only thing it adds is the
 * subject as a heading, which the conversation does not need because the thread's title is already
 * above it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

/** Sent or discarded from here, there is nothing left to draw. The shell closes a deleted tab. */
function gone(): void {
    props.ctx.log.debug("the draft is gone", { containerId: props.ctx.containerId });
}
</script>

<template>
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
        <div class="mail-scroll">
            <h1 v-if="ctx.mode === 'full'" class="mail-subject">{{ ctx.container.value.title }}</h1>
        </div>
        <MailDraft :ctx="ctx" :draft="ctx.container.value" @sent="gone" @discarded="gone" />
    </div>
</template>
