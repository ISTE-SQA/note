<script setup lang="ts">
import { formatWhen, readEvent, startsAt } from "../lib/model";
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
        class="flex w-full cursor-pointer items-center gap-3 border-0 bg-none px-3 py-2 text-start font-[inherit] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        type="button"
        :aria-label="`Open ${ctx.container.value.title || 'this event'}`"
        data-testid="event-embed-open"
        @click.stop="ctx.ui.open(ctx.containerId)"
    >
        <div
            class="flex min-w-11 flex-col items-center justify-center rounded-[calc(var(--radius)-2px)] bg-muted p-1 leading-[1.1]"
            aria-hidden="true"
        >
            <span class="text-[1.125rem] font-semibold">{{ day }}</span>
            <span class="text-[0.6875rem] text-muted-foreground uppercase">{{ month }}</span>
        </div>
        <div class="[&_p]:m-0">
            <p class="text-[0.875rem] font-medium">{{ ctx.container.value.title || "Untitled event" }}</p>
            <p class="text-[0.75rem] text-muted-foreground">{{ formatWhen(fields, locale) }}</p>
            <p v-if="fields.location" class="text-[0.75rem] text-muted-foreground">{{ fields.location }}</p>
        </div>
    </button>
</template>
