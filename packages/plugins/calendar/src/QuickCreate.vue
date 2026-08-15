<script setup lang="ts">
import { Button } from "@note/ui/button";
import DateField from "./DateField.vue";
import TimeField from "./TimeField.vue";
import { dismissible, keepOnScreen, untitled, type Anchor } from "./interaction";
import { endsAt, formatDay, formatTime, formatWhen, fromDayAndTime, startsAt, type EventFields } from "./model";
import { computed, nextTick, onMounted, ref, watch } from "vue";

/**
 * The popup a click on the grid opens (§7.9): a title, when it is, and two ways out.
 *
 * **Clicking a slot must not create anything.** A click is how you *look* at a calendar — at the
 * hour under the pointer, at the day you were about to read — and a grid that answers it by writing
 * a container has put "New event" in somebody's week and, worse, in everybody else's copy of it. So
 * the click draws this instead, nothing is written until Save, and Escape leaves no trace.
 *
 * It is deliberately not the editor. Location and notes are one field and one screen away — "More
 * options" opens the real thing with what has been typed so far already in it — because the whole
 * value of a quick create is that the common case is a title and a time.
 */
const props = defineProps<{
    fields: EventFields;
    at: Anchor;
    locale: string;
    weekStartsOn: number;
    today: Date;
}>();

const emit = defineEmits<{
    save: [draft: { title: string; fields: EventFields }];
    more: [draft: { title: string; fields: EventFields }];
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

onMounted(async () => {
    await nextTick();
    if (popup.value) {
        position.value = keepOnScreen(popup.value, props.at);
        popup.value.querySelector<HTMLInputElement>(".quick-title")?.focus();
    }
});
</script>

<template>
    <div
        ref="popup"
        class="quick"
        :style="{ left: `${position.left}px`, top: `${position.top}px` }"
        role="dialog"
        aria-label="New event"
        @keydown.enter.prevent="emit('save', draft())"
    >
        <input v-model="title" class="quick-title" type="text" aria-label="Title" placeholder="Add a title" />

        <p class="quick-when">{{ summary }}</p>

        <div class="quick-fields">
            <label class="quick-check">
                <input
                    type="checkbox"
                    :checked="fields.allDay"
                    @change="toggleAllDay(($event.target as HTMLInputElement).checked)"
                />
                All day
            </label>

            <div class="quick-row">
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

            <div class="quick-row">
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

        <div class="quick-actions">
            <Button variant="outline" size="sm" type="button" @click="emit('more', draft())">More options</Button>
            <span class="quick-spacer"></span>
            <Button variant="outline" size="sm" type="button" @click="emit('cancel')">Cancel</Button>
            <Button size="sm" type="button" @click="emit('save', draft())">Save</Button>
        </div>
    </div>
</template>
