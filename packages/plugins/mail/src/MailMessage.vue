<script setup lang="ts">
import MailBody from "./MailBody.vue";
import { readMessage, senderLabel, whenLabel } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * One message on its own — what opening a mail from search gives you, and what an embed of one in a
 * document is.
 *
 * The headers are drawn from `config`, which the mirror wrote, rather than parsed out of the body:
 * a mail's headers are structured and its body is not, and keeping them apart is what lets a list of
 * threads be drawn without opening anything.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));
</script>

<template>
    <article class="mail-single" data-slot="mail-message">
        <h1 class="mail-single-subject">{{ ctx.container.value.title }}</h1>
        <p class="mail-single-head">
            <span class="mail-single-from">{{ senderLabel(info) }}</span>
            <span v-if="info.from && info.fromName" class="mail-single-address">&lt;{{ info.from }}&gt;</span>
            <span class="mail-single-when">{{ whenLabel(info.date) }}</span>
        </p>
        <p v-if="info.to.length > 0" class="mail-single-recipients">to {{ info.to.join(", ") }}</p>
        <p v-if="info.cc.length > 0" class="mail-single-recipients">cc {{ info.cc.join(", ") }}</p>

        <MailBody :ctx="ctx" :container="ctx.container.value" :info="info" />
    </article>
</template>
