<script setup lang="ts">
import EventCard from "../components/EventCard.vue";
import EventView from "./EventView.vue";
import { formatWhen, readEvent, startsAt } from "../lib/model";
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

/** Where the click landed. The card measures nothing here — there is no grid — so this is the anchor. */
const card = ref<Anchor | null>(null);
</script>

<template>
    <button
        class="flex w-full cursor-pointer items-center gap-3 border-0 bg-none px-3 py-2 text-start font-[inherit] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        type="button"
        :aria-label="`Show ${ctx.container.value.title || 'this event'}`"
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
            <p class="text-[0.875rem] font-medium">{{ ctx.container.value.title || "Untitled event" }}</p>
            <p class="text-[0.75rem] text-muted-foreground">{{ formatWhen(fields, locale) }}</p>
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
