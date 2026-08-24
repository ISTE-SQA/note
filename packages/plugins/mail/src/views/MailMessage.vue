<script setup lang="ts">
import MailActions from "../components/MailActions.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import MailEntry from "../components/MailEntry.vue";
import { readMessage } from "../lib/config";
import { markRead } from "../lib/read";
import type { ContainerContext } from "@note/plugin-api";
import { computed, watchEffect } from "vue";

/**
 * One mail — which is what most mail is.
 *
 * This used to be the odd case: something for a message found through search or embedded in a
 * document, while everything in a folder was a thread. It is now the **common** case, because a mail
 * nobody has replied to is not a conversation and the mirror stopped pretending otherwise
 * (`mirror.ts`).
 *
 * Almost nothing is left here, and that is the point: the message itself is `MailEntry.vue`, which a
 * thread draws several of. One mail and a conversation are the same thing on screen, differing only in
 * how many of them there are.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));

/**
 * Opening a mail is reading it (`read.ts`).
 *
 * On the *body being drawn* rather than on the mount, which is the same thing here and deliberately
 * said this way: this view exists precisely when a message is the thing on screen, whether that is a
 * tab of its own, the folder's reading pane, or a mail somebody embedded in their notes. All three are
 * somebody looking at the message, and none of them is a listing.
 *
 * `watchEffect` because the container is reactive: a message mirrored while this was open — a mail
 * arriving in a tab left on a thread — is read the moment it is drawn, and a `seen` that has come back
 * from anywhere else stops this asking again.
 */
watchEffect(() => {
    if (!info.value.seen) {
        markRead(props.ctx, props.ctx.containerId);
    }
});
</script>

<template>
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-message">
        <!-- The mail scrolls; the box you answer it in does not. Reading a long message and then
             hunting for the reply box at the bottom of it is the one thing a mail client is for. -->
        <ScrollArea class="mail-scroll min-h-0 flex-auto">
            <div class="mail-scroll-body flex flex-col gap-3">
                <!-- Only when this mail is the page: every host that embeds it has already drawn a header
                 with the subject in it. -->
                <h1 v-if="ctx.mode === 'full'" class="text-[1.125rem]/[1.4] font-semibold">
                    {{ ctx.container.value.title }}
                </h1>

                <MailEntry :ctx="ctx" :container="ctx.container.value" :info="info" :open="true" detailed />

                <!-- Answering this makes it a conversation: the draft has to live somewhere, and where a
                 reply lives is a thread (`draft.ts`). The reader is taken to it, and the caret with
                 them. Under the message rather than on the floor of the pane: see `MailThread.vue`. -->
                <MailActions
                    :ctx="ctx"
                    :container="ctx.container.value"
                    :info="info"
                    :subject="ctx.container.value.title"
                />
            </div>
        </ScrollArea>
    </div>
</template>
