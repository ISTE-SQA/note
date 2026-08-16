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

/**
 * Sent or discarded from here, there is nothing left to draw: the shell drops a deleted container and
 * this view with it.
 *
 * Discarding can take the conversation as well — a thread that existed only to hold this reply is
 * un-made when it goes (`demote`) — and then there is somewhere to go: the mail, back in its folder.
 * Without that this tab would be left on a container that has stopped existing.
 */
function gone(mail?: string): void {
    props.ctx.log.debug("the draft is gone", { containerId: props.ctx.containerId });
    if (mail) {
        props.ctx.ui.open(mail, { replace: true });
    }
}
</script>

<template>
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
        <div class="mail-scroll flex min-h-0 flex-auto flex-col gap-3 overflow-y-auto px-5 pt-4 pb-6">
            <h1 v-if="ctx.mode === 'full'" class="text-[1.125rem]/[1.4] font-semibold">
                {{ ctx.container.value.title }}
            </h1>
        </div>
        <MailDraft :ctx="ctx" :draft="ctx.container.value" @sent="gone" @discarded="gone" />
    </div>
</template>
