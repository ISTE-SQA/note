<script setup lang="ts">
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { anchorAt } from "@note/ui/lib/anchor";
import { entryBox, EVENT_CARD_SLOT, OPEN_FROM_CARD, sideForBox, type Anchor } from "../lib/interaction";
import { describeFocus, describeTarget, revealTrace } from "../lib/debug";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type { ContainerContext } from "@note/plugin-api";

/**
 * An appointment, beside the thing that was clicked (§7.9).
 *
 * **Clicking an event is a question, not a journey.** "What is this, who is coming, where is it" is
 * asked of the week it is in, and answering it by replacing the week with a page — losing the day
 * either side, the tab that was there, and the place the reader had scrolled to — costs far more than
 * the answer is worth. So a click opens this, and the tab is what "Open" is for — a button the event's
 * view draws beside its title when it finds itself in here (`insideEventCard`).
 *
 * It is the same card as the one a click on an empty slot opens (`QuickCreate`), and deliberately: a
 * calendar with one shape for making an appointment and another for reading one is two calendars. The
 * difference is the content, which is not written here — **what is inside is the event's own view**,
 * handed in as the default slot, so the card and the page can never drift into two descriptions of
 * one meeting. `CalendarView` has the *calendar's* context and cannot make one for an entry, so it
 * mounts the event through `ui.embed` ({@link EventMount}) and the shell builds the context.
 *
 * **It only ever opens on the week.** An appointment clicked anywhere else — embedded in a page, in a
 * chat message, in an agenda, in a search result — goes to the calendar first, and this opens there
 * (ADR 0087). A card of this size drawn over the document somebody is reading covers what they were
 * reading to answer a question they asked about it; on the week the days either side of the meeting
 * are the rest of the answer. That also leaves one route in, so the loop guard this used to have to
 * dodge — a container may not embed itself, and an event's own embed rendering the card ran back
 * through itself — is no longer a thing anybody can reach.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The event this is about. Only used to find what the calendar drew for it. */
    containerId: string;
    /** Where the gesture landed, for when there is nothing drawn to be beside. */
    at: Anchor;
    /**
     * The grid to measure against, when there is one. The card opens beside the chip rather than at
     * the pointer for the same reason the quick-create popup does: a card over its own subject
     * answers a question by hiding it.
     */
    surface?: HTMLElement;
    /** What the button says it will open. The tooltip is the only place the card names the type. */
    label?: string;
}>();

const emit = defineEmits<{ open: []; close: [reason: string] }>();

/**
 * What reka last reported as a reason to dismiss, so the close says *why* (see `lib/debug.ts`). A card
 * that shuts by itself was otherwise indistinguishable from one somebody clicked away.
 */
let lastDismiss = "unknown";

function noteDismiss(kind: string, event: CustomEvent<{ originalEvent: Event }> | KeyboardEvent): void {
    const original = event instanceof KeyboardEvent ? event : event.detail.originalEvent;
    lastDismiss = `${kind} on ${describeTarget(original)}`;
    revealTrace(props.ctx, "card dismiss event", {
        containerId: props.containerId,
        kind,
        target: describeTarget(original),
        focus: describeFocus(),
        prevented: event.defaultPrevented
    });
}

function onOpenChange(value: boolean): void {
    if (!value) {
        revealTrace(props.ctx, "card asked to close", { containerId: props.containerId, because: lastDismiss });
        emit("close", lastDismiss);
    }
}

onMounted(() => revealTrace(props.ctx, "card mounted", { containerId: props.containerId }));
onBeforeUnmount(() => revealTrace(props.ctx, "card unmounting", { containerId: props.containerId }));

/** The popup is `w-[26rem]`. `sideForBox` needs the number, and this is the one place it is written. */
const WIDTH = 416;

/*
 * Measured once, when the card opens: the chip does not move while it is up, and floating-ui reads
 * the rect back on every reposition anyway. `null` when the event is not on screen — a card opened
 * from an embed in a document has no grid to be beside — and then the pointer is the anchor.
 */
const drawn = ref(entryBox(props.surface, props.containerId));

const reference = anchorAt(() => {
    const box = drawn.value;
    return box
        ? { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top }
        : { x: props.at.x, y: props.at.y };
});

const side = computed(() => (drawn.value ? sideForBox(drawn.value, WIDTH) : "bottom"));

/**
 * The shell floats the agent's button over the bottom right of the pane, and it is opaque and above
 * everything — so the card declares itself as space that must stay clear (ADR 0016) for as long as it
 * is open, exactly as `QuickCreate` does.
 *
 * From the content's own open rather than from `onMounted`: reka mounts and positions in one tick, and
 * `PopoverContent` renders through a portal, so a `ref` on it is the portal anchor rather than the
 * card whose box has to be measured.
 */
let release: (() => void) | undefined;

async function ready(event: Event): Promise<void> {
    const element = event.target;
    await nextTick();
    if (element instanceof HTMLElement) {
        release = props.ctx.ui.reserve(element);
    }
}

onBeforeUnmount(() => release?.());

/**
 * A click in the date picker, the clock or the people list is not a click outside this card.
 *
 * The event's view is full of fields that open a popup of their own, and every one of them renders
 * through a **portal** — so its card is a sibling of this one rather than a descendant, and reka reads
 * a pointer landing in it as an interaction outside this layer. Picking a date would close the card
 * that was showing the date being picked.
 *
 * `composedPath()`, not `target`: a plugin runs in a shadow root and an event crossing that boundary
 * is retargeted, so by the time this reads it `target` is the shadow host and `closest` looks inside
 * nothing. `data-dismissable-layer` is reka's own mark on every such card, which is what makes this
 * recognise the popups that do not exist yet. It cannot swallow a real click away: the interaction is
 * already known to be outside this card, so a hit inside a dismissable layer is a hit inside a
 * *nested* one.
 */
/**
 * Whether focus has ever been inside this card.
 *
 * The card never takes focus when it opens (`open-auto-focus` is prevented, so a reveal does not
 * steal the caret), which means a focus change elsewhere is not focus *leaving* it — and treating it as
 * one closed the card a revealed event had just opened: the notification centre gave focus back to the
 * bell as it closed, the desktop app focuses its window on a toast's click, and either landing a moment
 * after the card was up read as "dismiss". A click outside and Escape still close it as ever.
 */
let hadFocus = false;

function markFocused(): void {
    hadFocus = true;
}

function focusOutside(event: CustomEvent<{ originalEvent: Event }>): void {
    if (!hadFocus) {
        noteDismiss(`${event.type} (ignored: the card never had focus)`, event);
        event.preventDefault();
        return;
    }
    insideANestedPopup(event);
}

function insideANestedPopup(event: CustomEvent<{ originalEvent: Event }>): void {
    noteDismiss(event.type, event);
    const inNestedLayer = event.detail.originalEvent
        .composedPath()
        .some((node) => node instanceof Element && node.matches("[data-dismissable-layer]"));
    if (inNestedLayer) {
        event.preventDefault();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="onOpenChange">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="relative flex w-[26rem] flex-col rounded-lg p-0 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            :side="side"
            align="start"
            :side-offset="10"
            prioritize-position
            :aria-label="label ?? 'Event'"
            :data-slot="EVENT_CARD_SLOT"
            data-testid="event-card"
            @open-auto-focus.prevent="ready($event)"
            @pointer-down-outside="insideANestedPopup"
            @focus-outside="focusOutside"
            @focusin="markFocused"
            @escape-key-down="noteDismiss('escape', $event)"
        >
            <!--
                The event, in a box that grows to it and stops.

                **The ceiling is on the scroller, not on this box**, and that distinction is the whole
                of why the first attempt clipped the notes off with no scrollbar: reka's viewport is
                `height: 100%`, a percentage only resolves against a definite height, and a card that
                shrink-wraps its content never has one. So the viewport took the form's full height,
                and `overflow-hidden` here quietly cut it in half — measured at 749px of content in a
                554px card, `scrollHeight === clientHeight`, the wheel doing nothing.

                `--scroll-area-bound` is `.scroll-area-bounded`'s length (`@note/ui/base.css`) and a
                custom property, so it **inherits across the shadow boundary** into the event's own
                view — which is the only way to reach it from out here, and the same mechanism that
                carries the theme in. A `min()` of a viewport length and a fixed one keeps the card on
                a short window as well as a tall one.
            -->
            <!-- The way out to a tab is the view's to draw, at the end of its title, so that it scrolls
                 with the form rather than floating over it (`OPEN_FROM_CARD`, `lib/interaction.ts`).
                 No close button either: Escape and a click outside dismiss a popover. -->
            <div
                class="min-h-0 overflow-hidden rounded-lg [--scroll-area-bound:min(65vh,32rem)]"
                @[OPEN_FROM_CARD]="emit('open')"
            >
                <slot />
            </div>
        </PopoverContent>
    </Popover>
</template>
