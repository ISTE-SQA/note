<script setup lang="ts">
import { formatWhen, readEvent } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/** One event, printed (§5): the fields, labelled, with the notes underneath. */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;
</script>

<template>
    <article class="event-export">
        <h1>{{ ctx.container.value.title || "Untitled event" }}</h1>
        <p><strong>When:</strong> {{ formatWhen(fields, locale) }}</p>
        <p v-if="fields.location"><strong>Where:</strong> {{ fields.location }}</p>
        <p v-if="fields.notes" class="event-export-notes">{{ fields.notes }}</p>
    </article>
</template>
