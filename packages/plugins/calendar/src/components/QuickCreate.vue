<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { Label } from "@note/ui/label";
import { Button } from "@note/ui/button";
import DateField from "./DateField.vue";
import TimeField from "./TimeField.vue";
import Invitees from "./Invitees.vue";
import { beside, dismissible, drawnBox, keepOnScreen, untitled, type Anchor } from "../lib/interaction";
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

const popup = dismissible(() => emit("cancel"));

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
 * Who to ask, decided *here* rather than only after the event exists (§7.9).
 *
 * A meeting is made because of the people in it — deciding who is coming is not an afterthought to be
 * done in a second screen once the appointment has been filed. The guest list is written with the
 * event when it is saved, so nothing is sent from this popup and nothing has to be: sending stays one
 * button, on the event, where the list can also say what happened to each row.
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

const position = ref<{ left: number; top: number }>({ left: props.at.x, top: props.at.y });

/**
 * Nothing is shown until it has been placed. It cannot be measured before it is in the document and it
 * cannot be placed before it is measured, so the first frame is always at the fallback position — and
 * now that the popup opens beside the event rather than under the pointer, that first frame is a jump
 * across the pane rather than a couple of pixels.
 */
const placed = ref(false);

/**
 * The shell floats the agent's button over the bottom right corner of the pane, and a popup is exactly
 * the kind of thing it lands on top of: the button is round, opaque and above everything, and what it
 * covers here is Save. So the popup declares itself as space that must stay clear (ADR 0016) and the
 * button climbs over it for as long as this is open. It is the popup's own box, not the pane's corner —
 * a reservation is the visible thing (ADR 0017), and while this is up that is the whole card.
 */
let release: (() => void) | undefined;

onMounted(async () => {
    await nextTick();
    const element = popup.value;
    if (!element) {
        return;
    }
    // Beside what the grid has drawn, and only at the pointer when there is nothing drawn to be beside.
    const drawn = drawnBox(props.surface);
    position.value = drawn ? beside(element, drawn) : keepOnScreen(element, props.at);
    placed.value = true;

    // Both of these wait for the class to land. A `visibility: hidden` element cannot take focus, and
    // the shell measures only what it can see (`state/reserved.ts`), so reserving a hidden box is a
    // reservation the button ignores.
    await nextTick();
    release = props.ctx.ui.reserve(element);
    element.querySelector<HTMLInputElement>(".quick-title")?.focus();
});

onBeforeUnmount(() => release?.());
</script>

<template>
    <div
        ref="popup"
        class="quick fixed z-40 flex w-76 flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-[0_8px_24px_rgb(0_0_0/12%)]"
        :class="placed ? 'visible' : 'invisible'"
        :style="{ left: `${position.left}px`, top: `${position.top}px` }"
        role="dialog"
        aria-label="New event"
        @keydown.enter.prevent="emit('save', draft())"
    >
        <input
            v-model="title"
            class="quick-title border-0 border-b border-border bg-transparent px-0 py-0.5 text-[1rem] font-semibold text-foreground focus-visible:border-b-ring focus-visible:outline-none"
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
             have the meeting at all. Nothing is sent from this popup — the invitations go out from the
             event, with one button that says what it is about to do. -->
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
            <Button size="sm" type="button" data-testid="quick-save" @click="emit('save', draft())">Save</Button>
        </div>
    </div>
</template>
