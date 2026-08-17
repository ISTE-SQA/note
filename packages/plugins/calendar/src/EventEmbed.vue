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
 *
 * So **the card is the way in**: a click opens the event. It has to be said here rather than left to
 * the chrome around it, because a click that nothing catches does not stop — it carries on up through
 * the shadow host into whatever the embed is sitting in, and pressing an appointment inside a chat
 * message registered as pressing the message. `.stop` is the other half of that: the event opens, and
 * the surface underneath is not also told about it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;

const day = computed(() => new Intl.DateTimeFormat(locale, { day: "numeric" }).format(startsAt(fields.value)));
const month = computed(() => new Intl.DateTimeFormat(locale, { month: "short" }).format(startsAt(fields.value)));
</script>

<template>
    <button
        class="event-embed"
        type="button"
        :aria-label="`Open ${ctx.container.value.title || 'this event'}`"
        data-testid="event-embed-open"
        @click.stop="ctx.ui.open(ctx.containerId)"
    >
        <div class="event-embed-date" aria-hidden="true">
            <span class="event-embed-day">{{ day }}</span>
            <span class="event-embed-month">{{ month }}</span>
        </div>
        <div class="event-embed-body">
            <p class="event-embed-title">{{ ctx.container.value.title || "Untitled event" }}</p>
            <p class="event-embed-when">{{ formatWhen(fields, locale) }}</p>
            <p v-if="fields.location" class="event-embed-where">{{ fields.location }}</p>
        </div>
    </button>
</template>
