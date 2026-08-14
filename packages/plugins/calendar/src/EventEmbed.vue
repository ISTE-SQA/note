<script setup lang="ts">
import { formatWhen, readEvent, startsAt } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * An event inside something else: a line in a document, a mail, a chat message.
 *
 * Two lines and a date block — what a person needs to know to recognise an appointment they already
 * have, which is what an embedded event is for. Editing it means opening it; the fields are a form
 * and a form in the middle of a paragraph is a trap for the caret.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;

const day = computed(() => new Intl.DateTimeFormat(locale, { day: "numeric" }).format(startsAt(fields.value)));
const month = computed(() => new Intl.DateTimeFormat(locale, { month: "short" }).format(startsAt(fields.value)));
</script>

<template>
    <div class="event-embed">
        <div class="event-embed-date" aria-hidden="true">
            <span class="event-embed-day">{{ day }}</span>
            <span class="event-embed-month">{{ month }}</span>
        </div>
        <div class="event-embed-body">
            <p class="event-embed-title">{{ ctx.container.value.title || "Untitled event" }}</p>
            <p class="event-embed-when">{{ formatWhen(fields, locale) }}</p>
            <p v-if="fields.location" class="event-embed-where">{{ fields.location }}</p>
        </div>
    </div>
</template>
