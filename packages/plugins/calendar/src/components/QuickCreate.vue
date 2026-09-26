<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Button } from "@note/ui/button";
import { DateField } from "@note/ui/date-time";
import { TimeField } from "@note/ui/date-time";
import Invitees from "./Invitees.vue";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { anchorAt } from "@note/ui/lib/anchor";
import { drawnBox, sideForBox, untitled, type Anchor } from "../lib/interaction";
import {
    endsAt,
    formatDay,
    formatTime,
    formatWhen,
    fromDayAndTime,
    inviteeKey,
    startsAt,
    type EventFields,
    type Invitee
} from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

/**
 * The popup a click on the grid opens (§7.9): a title, when it is, and two ways out.
 *
 * **Clicking a slot must not create anything.** A click is how you *look* at a calendar — at the
 * hour under the pointer, at the day you were about to read — and a grid that answers it by writing
 * a container has put "New event" in somebody's week and, worse, in everybody else's copy of it. So
 * the click draws this instead, nothing is written until Save, and Escape leaves no trace.
 *
 * It is deliberately not the editor: the whole value of a quick create is that the common case is a
 * title and a time. Location and notes are in the event's own view, which is where you go *after*
 * there is an event — there was a "More options" button here, and it lied, because the only way it
 * could hand the draft to an editor that edits containers was to write the container first. A button
 * on an unsaved thing that saves it is worse than no button: Cancel beside it no longer means
 * anything.
 */
const props = defineProps<{
    ctx: ContainerContext;
    fields: EventFields;
    /** Where the gesture ended. Only used when the event being written is not drawn anywhere. */
    at: Anchor;
    /** The grid this is about, so the popup can open beside the block the calendar has drawn in it. */
    surface?: HTMLElement;
    locale: string;
    weekStartsOn: number;
    today: Date;
}>();

const emit = defineEmits<{
    save: [draft: { title: string; fields: EventFields }];
    /** Every edit, so the grid behind this can keep drawing what is about to be created. */
    change: [draft: { title: string; fields: EventFields }];
    cancel: [];
}>();

const title = ref("");
const fields = ref<EventFields>({ ...props.fields });

/** The two halves of a date-time, which is what `<input type="date">` and `time` deal in. */
const startDay = ref("");
const startTime = ref("");
const endDay = ref("");
const endTime = ref("");

function spread(value: EventFields): void {
    const begins = startsAt(value);
    const ends = value.allDay ? new Date(endsAt(value).getTime() - 86_400_000) : endsAt(value);
    startDay.value = formatDay(begins);
    startTime.value = formatTime(begins);
    endDay.value = formatDay(ends);
    endTime.value = formatTime(ends);
}

spread(fields.value);

/** Re-reads the inputs into the stored shape — the same rules the full editor applies. */
function gather(): void {
    if (fields.value.allDay) {
        fields.value.start = startDay.value;
        fields.value.end = endDay.value < startDay.value ? startDay.value : endDay.value;
        return;
    }
    const begins = fromDayAndTime(startDay.value, startTime.value || "09:00");
    let ends = fromDayAndTime(endDay.value || startDay.value, endTime.value || startTime.value || "10:00");
    if (ends.getTime() <= begins.getTime()) {
        ends = new Date(begins.getTime() + 60 * 60 * 1000);
        endDay.value = formatDay(ends);
        endTime.value = formatTime(ends);
    }
    fields.value.start = begins.toISOString();
    fields.value.end = ends.toISOString();
}

/**
 * Turning the clock on and off has to keep the day, which is the one thing the user chose by
 * pointing at it. `spread` then rewrites the inputs, so the times a timed event comes back with are
 * the ones it had rather than midnight.
 */
function toggleAllDay(value: boolean): void {
    const begins = startsAt(fields.value);
    const ends = fields.value.allDay ? new Date(endsAt(fields.value).getTime() - 86_400_000) : endsAt(fields.value);
    if (value) {
        fields.value = { ...fields.value, allDay: true, start: formatDay(begins), end: formatDay(ends) };
    } else {
        const start = fromDayAndTime(formatDay(begins), "09:00");
        const end = new Date(start.getTime() + 60 * 60 * 1000);
        fields.value = { ...fields.value, allDay: false, start: start.toISOString(), end: end.toISOString() };
    }
    spread(fields.value);
}

const summary = computed(() => formatWhen(fields.value, props.locale));

/**
 * What Save says, which has to be the whole truth when pressing it also mails people: "Save & invite
 * 2". A button that quietly sent would be the one thing a calendar must never do to its owner.
 */
const saveLabel = computed(() => {
    const count = fields.value.invitees.length;
    return count === 0 ? "Save" : `Save & invite ${count}`;
});

/**
 * Who to ask, decided *here* rather than only after the event exists (§7.9).
 *
 * A meeting is made because of the people in it — deciding who is coming is not an afterthought to be
 * done in a second screen once the appointment has been filed. So the guest list is written with the
 * event, and **saving invites them**: `CalendarView.create` sends as soon as the container exists.
 *
 * There is no send button in this card, and that is not the old reason (there was nothing yet for an
 * invitation to be *about*). It is that Save is the send: one button, saying what it is about to do
 * before it is pressed, which is ADR 0029's "send on a click" with the click being the one that files
 * the appointment. Two buttons would be a card where the safe-looking one is the one that leaves the
 * building.
 */
function addInvitee(invitee: Invitee): void {
    if (!fields.value.invitees.some((existing) => inviteeKey(existing) === inviteeKey(invitee))) {
        fields.value = { ...fields.value, invitees: [...fields.value.invitees, invitee] };
    }
}

function removeInvitee(invitee: Invitee): void {
    fields.value = {
        ...fields.value,
        invitees: fields.value.invitees.filter((existing) => inviteeKey(existing) !== inviteeKey(invitee))
    };
}

function draft(): { title: string; fields: EventFields } {
    return { title: title.value.trim() || untitled, fields: { ...fields.value } };
}

/**
 * The bar on the grid is the answer to "what am I about to create", so it follows this rather than
 * the span that opened it: move the day, turn the clock off, type a name, and the thing behind the
 * popup becomes what you would get. A preview that showed only where the drag stopped would go stale
 * on the first edit, which is the moment it matters most.
 */
watch([title, fields], () => emit("change", draft()), { deep: true });

// --- placing it ----------------------------------------------------------------------------------

/** The popup is `w-76`. `sideForBox` needs the number, and this is the one place it is written down. */
const WIDTH = 304;

/**
 * Beside what the grid has drawn, and only at the pointer when there is nothing drawn to be beside.
 *
 * Measured once, on mount: the drawn block does not move while this is open, and floating-ui reads the
 * rect back on every reposition anyway. There is no "place it after measuring it" step left — the old
 * one had to hide the card for a frame, because it could not be measured before it was in the document
 * and could not be placed before it was measured, and the first frame was a jump across the pane.
 */
const drawn = ref<ReturnType<typeof drawnBox>>(null);
const reference = anchorAt(() => {
    const box = drawn.value;
    return box
        ? { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top }
        : { x: props.at.x, y: props.at.y };
});
const side = computed(() => (drawn.value ? sideForBox(drawn.value, WIDTH) : "bottom"));

/**
 * The shell floats the agent's button over the bottom right corner of the pane, and a popup is exactly
 * the kind of thing it lands on top of: the button is round, opaque and above everything, and what it
 * covers here is Save. So the popup declares itself as space that must stay clear (ADR 0016) and the
 * button climbs over it for as long as this is open. It is the popup's own box, not the pane's corner —
 * a reservation is the visible thing (ADR 0016), and while this is up that is the whole card.
 */
let release: (() => void) | undefined;

onMounted(async () => {
    // After a tick: the grid marks `.is-pending` in the same render that mounts this, so measuring in
    // `onMounted` finds nothing and the card falls back to the pointer — which is the whole behaviour
    // this is here to avoid. The old code awaited a tick for the same reason.
    await nextTick();
    drawn.value = drawnBox(props.surface);
});

/**
 * The reservation and the caret, both once the card is really on screen.
 *
 * The shell measures only what it can see (`state/reserved.ts`), and reka mounts the content and
 * positions it in the same tick, so this runs from the content's own open rather than from this
 * component's `onMounted` — which fires while there is no card yet. The element comes off the event
 * because `PopoverContent` renders through a portal: a `ref` on it is a component whose `$el` is the
 * portal anchor, not the card, and `reserve` needs the card's real box.
 */
async function ready(event: Event): Promise<void> {
    const element = event.target;
    await nextTick();
    if (!(element instanceof HTMLElement)) {
        return;
    }
    release = props.ctx.ui.reserve(element);
    element.querySelector<HTMLInputElement>(".quick-title")?.focus();
}

onBeforeUnmount(() => release?.());

/**
 * A click in the date picker, the clock or the people list is not a click outside this popup.
 *
 * Everything in this card that opens a second popup — `DateField`, `TimeField`, the suggestions under
 * the invitee box — renders it through a **portal**, so its card is a sibling of this one rather than
 * a descendant. reka therefore reads a pointer landing in it as an interaction outside *this* layer,
 * dismisses, and `update:open(false)` becomes `cancel`: choosing a person threw away the half-written
 * event (reported 2026-08-27). Picking a date or a time did the same.
 *
 * **`composedPath()`, not `target`.** This is the whole of why the obvious fix does not work. A plugin
 * runs in a shadow root, reka listens for the pointer on the document, and an event crossing a shadow
 * boundary is **retargeted**: by the time it is read out here `target` is the shadow *host* — one
 * `<div>` in the shell, the same one whatever was actually clicked — so `target.closest(...)` looks
 * inside nothing and answers no, for a click that plainly landed in the list. The composed path is the
 * real chain, all 25 nodes of it, and it is only there to be read while the event is being dispatched,
 * which is where this runs.
 *
 * `data-dismissable-layer` is reka's own mark on every such card, so this recognises the popups that do
 * not exist yet as well as the three that do. It cannot swallow a real click away: by the time this
 * runs the interaction is already known to be outside this card, so a hit inside a dismissable layer
 * is a hit inside a *nested* one. Escape and a click on the grid still close the draft.
 */
function insideANestedPopup(event: CustomEvent<{ originalEvent: Event }>): void {
    const inNestedLayer = event.detail.originalEvent
        .composedPath()
        .some((node) => node instanceof Element && node.matches("[data-dismissable-layer]"));
    if (inNestedLayer) {
        event.preventDefault();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('cancel')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="quick flex w-76 flex-col gap-2 rounded-lg p-3 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            :side="side"
            align="start"
            :side-offset="10"
            prioritize-position
            aria-label="New event"
            @open-auto-focus.prevent="ready($event)"
            @keydown.enter.prevent="emit('save', draft())"
            @pointer-down-outside="insideANestedPopup"
            @focus-outside="insideANestedPopup"
        >
            <!-- `@note/ui`'s `Input`, like every other box in this card. It was a bare `<input>`
                 wearing a hand-written underline: a different height, a different focus mark and a
                 different border colour from the two date fields directly under it, in a popup whose
                 whole content is four fields. `.quick-title` stays as the hook `ready()` focuses. -->
            <Input
                v-model="title"
                class="quick-title font-medium"
                type="text"
                aria-label="Title"
                placeholder="Add a title"
            />

            <p class="text-[0.75rem] text-muted-foreground">{{ summary }}</p>

            <div class="flex flex-col gap-1.5">
                <Label class="flex items-center gap-1.5 text-[0.8125rem] font-normal">
                    <Checkbox :model-value="fields.allDay" @update:model-value="toggleAllDay(!fields.allDay)" />
                    All day
                </Label>

                <div class="flex gap-1.5">
                    <DateField
                        v-model="startDay"
                        :today="today"
                        :week-starts-on="weekStartsOn"
                        :locale="locale"
                        label="Start day"
                        @update:model-value="gather"
                    />
                    <TimeField
                        v-if="!fields.allDay"
                        v-model="startTime"
                        :locale="locale"
                        label="Start time"
                        @update:model-value="gather"
                    />
                </div>

                <div class="flex gap-1.5">
                    <DateField
                        v-model="endDay"
                        :today="today"
                        :week-starts-on="weekStartsOn"
                        :locale="locale"
                        label="End day"
                        @update:model-value="gather"
                    />
                    <TimeField
                        v-if="!fields.allDay"
                        v-model="endTime"
                        :locale="locale"
                        label="End time"
                        @update:model-value="gather"
                    />
                </div>
            </div>

            <!-- The guest list, here rather than only in the editor: who is coming is part of deciding to
                 have the meeting at all. No send button of its own — Save is the send, and says so. -->
            <Invitees
                :ctx="ctx"
                :invitees="fields.invitees"
                :editable="true"
                :can-send="false"
                @add="addInvitee"
                @remove="removeInvitee"
            />

            <div class="flex items-center justify-end gap-1.5">
                <Button variant="outline" size="sm" type="button" @click="emit('cancel')">Cancel</Button>
                <Button size="sm" type="button" data-testid="quick-save" @click="emit('save', draft())">
                    {{ saveLabel }}
                </Button>
            </div>
        </PopoverContent>
    </Popover>
</template>
