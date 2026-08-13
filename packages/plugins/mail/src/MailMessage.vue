<script setup lang="ts">
import MailComposer from "./MailComposer.vue";
import MailEntry from "./MailEntry.vue";
import { readMessage } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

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
</script>

<template>
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-message">
        <!-- The mail scrolls; the box you answer it in does not. Reading a long message and then
             hunting for the reply box at the bottom of it is the one thing a mail client is for. -->
        <div class="mail-scroll">
            <!-- Only when this mail is the page: every host that embeds it has already drawn a header
                 with the subject in it. -->
            <h1 v-if="ctx.mode === 'full'" class="mail-subject">{{ ctx.container.value.title }}</h1>

            <MailEntry :ctx="ctx" :container="ctx.container.value" :info="info" :open="true" detailed />
        </div>

        <MailComposer :ctx="ctx" :container="ctx.container.value" :info="info" :subject="ctx.container.value.title" />
    </div>
</template>
