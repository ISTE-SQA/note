<script setup lang="ts">
import MailDraft from "../components/MailDraft.vue";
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

/**
 * Sent or discarded from here, there is nothing left to draw: the shell drops a deleted container and
 * this view with it.
 *
 * Discarding used to be able to take the conversation with it as well, and this had somewhere to send
 * the reader. Since ADR 0090 it cannot: a thread holding one message is a mail, and throwing away a
 * reply written in it leaves it standing.
 */
function gone(): void {
    props.ctx.log.debug("the draft is gone", { containerId: props.ctx.containerId });
}
</script>

<template>
    <!--
        Top to bottom, with the writing box taking whatever is left.

        This used to put a scrolling column above the composer, so a draft opened on its own — a *new*
        mail, with nothing to reply to — hung at the bottom of the pane under a field of empty space,
        and the box to write in stopped growing at 12rem. There is nothing above a new mail: the
        heading is a line, and the rest of the pane is the mail.
    -->
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
        <h1 v-if="ctx.mode === 'full'" class="flex-none px-5 pt-4 text-[1.125rem]/[1.4] font-semibold">
            {{ ctx.container.value.title }}
        </h1>
        <MailDraft :ctx="ctx" :draft="ctx.container.value" :fill="ctx.mode === 'full'" @sent="gone" @discarded="gone" />
    </div>
</template>
