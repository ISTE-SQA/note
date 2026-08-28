<script setup lang="ts">
import { CANCELLED_TITLE } from "../lib/chip";
import { formatWhen, isCancelled, readEvent, startsAt } from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * An event inside something else: a line in a document, a mail, a chat message.
 *
 * Two lines and a date block — what a person needs to know to recognise an appointment they already
 * have, which is what an embedded event is for. Editing it means opening it; the fields are a form
 * and a form in the middle of a paragraph is a trap for the caret.
 *
 * **A click goes to the calendar** (§7.9, ADR 0087), and the appointment's card opens there, on the
 * week it is in. It used to open that card *here* — and a popover the width of the whole form, drawn
 * over the document or the conversation somebody is reading, covers what they were reading in order
 * to answer a question they asked about it. The week is where an appointment has room, and where the
 * days either side of it are the rest of the answer.
 *
 * So this opens the event the **ordinary** way: not `exact`, so the calendar it lives in captures it,
 * opens instead of it, and is handed the entry to show. An event in no calendar — nothing makes one,
 * and nothing forbids it either — falls back to a tab of its own, which is what an uncaptured open
 * has always meant.
 *
 * `.stop` is the other half of it: a click that nothing catches carries on up through the shadow host
 * into whatever the embed is sitting in, and pressing an appointment inside a chat message registered
 * as pressing the message.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;

const day = computed(() => new Intl.DateTimeFormat(locale, { day: "numeric" }).format(startsAt(fields.value)));
const month = computed(() => new Intl.DateTimeFormat(locale, { month: "short" }).format(startsAt(fields.value)));

/**
 * Called off, said in both of the ways a row can say it (§7.9).
 *
 * **Grey and struck through**, which is the drawing the grids use, so the appointment reads the same
 * in a chat message as it does in the week it is missing from — and **the word**, because out here
 * there is room for it and a strike on one line of a paragraph is a font choice until it is named.
 *
 * The word goes on the *when* rather than beside the title: what a cancellation changes is that the
 * meeting is not happening at that time, and it is the line the eye is already on.
 */
const cancelled = computed(() => isCancelled(fields.value));

const when = computed(() => {
    const spelled = formatWhen(fields.value, locale);
    return cancelled.value ? `Cancelled · ${spelled}` : spelled;
});

/** What the click will do, for anyone who cannot see where it lands. */
const label = computed(() => {
    const title = props.ctx.container.value.title || "this event";
    return cancelled.value ? `Show ${title} in the calendar (cancelled)` : `Show ${title} in the calendar`;
});
</script>

<template>
    <button
        class="flex w-full cursor-pointer items-center gap-3 border-0 bg-none px-3 py-2 text-start font-[inherit] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        type="button"
        :aria-label="label"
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
            <p class="text-[0.875rem] font-medium" :class="cancelled ? CANCELLED_TITLE : ''">
                {{ ctx.container.value.title || "Untitled event" }}
            </p>
            <p class="text-[0.75rem] text-muted-foreground">{{ when }}</p>
            <p v-if="fields.location" class="text-[0.75rem] text-muted-foreground">{{ fields.location }}</p>
        </div>
    </button>
</template>
