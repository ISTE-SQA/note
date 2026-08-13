<script setup lang="ts">
import MailBody from "./MailBody.vue";
import MailComposer from "./MailComposer.vue";
import { avatarColours, initialsOf } from "./avatar";
import { readMessage, senderLabel, whenLabel } from "./config";
import { startMailDrag } from "./drag";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * One mail — which is what most mail is.
 *
 * This used to be the odd case: something for a message found through search or embedded in a
 * document, while everything in a folder was a thread. It is now the **common** case, because a mail
 * nobody has replied to is not a conversation and the mirror stopped pretending otherwise
 * (`mirror.ts`). So it has what a reader of a single mail needs and did not have before: the sender's
 * face, a handle to drag it by, and the three ways to answer it.
 *
 * The headers are drawn from `config`, which the mirror wrote, rather than parsed out of the body: a
 * mail's headers are structured and its body is not, and keeping them apart is what lets a list of
 * mails be drawn without opening any of them.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));
const colours = computed(() => avatarColours(info.value));
</script>

<template>
    <article class="mail-single" :data-mode="ctx.mode" data-slot="mail-message">
        <!-- As in the thread: the subject only when this mail is the page, because every host that
             embeds it has already drawn a header with the subject in it. -->
        <h1 v-if="ctx.mode === 'full'" class="mail-single-subject">{{ ctx.container.value.title }}</h1>

        <div
            class="mail-single-head"
            draggable="true"
            @dragstart="startMailDrag($event, ctx.containerId, ctx.container.value.title)"
        >
            <span
                class="mail-avatar"
                aria-hidden="true"
                :style="{ background: colours.background, color: colours.foreground }"
                >{{ initialsOf(info) }}</span
            >
            <div class="mail-single-who">
                <p class="mail-single-from">
                    {{ senderLabel(info) }}
                    <span v-if="info.from && info.fromName" class="mail-single-address">&lt;{{ info.from }}&gt;</span>
                </p>
                <p v-if="info.to.length > 0" class="mail-single-recipients">to {{ info.to.join(", ") }}</p>
                <p v-if="info.cc.length > 0" class="mail-single-recipients">cc {{ info.cc.join(", ") }}</p>
            </div>
            <span class="mail-single-when" :title="info.date">{{ whenLabel(info.date) }}</span>
        </div>

        <MailBody :ctx="ctx" :container="ctx.container.value" :info="info" />

        <MailComposer :ctx="ctx" :container="ctx.container.value" :info="info" :subject="ctx.container.value.title" />
    </article>
</template>
