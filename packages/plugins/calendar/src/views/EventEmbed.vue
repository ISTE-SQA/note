<script setup lang="ts">
import EventCard from "../components/EventCard.vue";
import EventView from "./EventView.vue";
import { CANCELLED_TITLE } from "../lib/chip";
import { formatWhen, isCancelled, readEvent, startsAt } from "../lib/model";
import { anchorOf, type Anchor } from "../lib/interaction";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref } from "vue";

/**
 * An event inside something else: a line in a document, a mail, a chat message.
 *
 * Two lines and a date block — what a person needs to know to recognise an appointment they already
 * have, which is what an embedded event is for. Editing it means opening it; the fields are a form
 * and a form in the middle of a paragraph is a trap for the caret.
 *
 * **So the card is the way in**, and a click opens it *here* rather than somewhere else: the reader
 * is in the middle of a document or a conversation, and taking the page away to answer "what is this
 * meeting" is a poor trade for two lines they were already looking at. `EventCard` is the same card
 * the calendar's grids open, and its one button is the tab, for when the answer is not enough.
 *
 * `.stop` is the other half of that: a click that nothing catches carries on up through the shadow
 * host into whatever the embed is sitting in, and pressing an appointment inside a chat message
 * registered as pressing the message.
 *
 * The card holds `EventView` **directly** rather than through `ui.embed`, and has to: this context is
 * already the event's, and a container may not embed itself — the shell's loop guard refuses it, and
 * is right to, because the chain from the card's portal runs back through this very embed.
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

const label = computed(() => {
    const title = props.ctx.container.value.title || "this event";
    return cancelled.value ? `Show ${title} (cancelled)` : `Show ${title}`;
});

/** Where the click landed. The card measures nothing here — there is no grid — so this is the anchor. */
const card = ref<Anchor | null>(null);
</script>

<template>
    <button
        class="flex w-full cursor-pointer items-center gap-3 border-0 bg-none px-3 py-2 text-start font-[inherit] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        type="button"
        :aria-label="label"
        data-testid="event-embed-open"
        @click.stop="card = anchorOf($event)"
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

    <EventCard
        v-if="card"
        :ctx="ctx"
        :container-id="ctx.containerId"
        :at="card"
        :label="ctx.container.value.title || 'Untitled event'"
        @open="
            card = null;
            ctx.ui.open(ctx.containerId, { exact: true });
        "
        @close="card = null"
    >
        <EventView :ctx="ctx" />
    </EventCard>
</template>
