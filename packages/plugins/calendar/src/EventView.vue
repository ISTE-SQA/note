<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { Field, FieldLabel } from "@note/ui/field";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Button } from "@note/ui/button";
import DateField from "./DateField.vue";
import TimeField from "./TimeField.vue";
import { weekStartsOn as weekStartFor } from "./locale";
import { refile } from "./periods";
import {
    endsAt,
    eventConfig,
    formatDay,
    formatTime,
    formatWhen,
    fromDayAndTime,
    readEvent,
    startsAt,
    type EventFields
} from "./model";
import { appendProse, createProse, type ContainerContext } from "@note/plugin-api";
import { ProseField } from "@note/editor-document/prose";
import { computed, onMounted, ref, watch } from "vue";

/**
 * One event, as a tab (§7.9). Six fields and nothing else — the whole point of an entry is that it
 * is small, and a form with a section per field would make a two-line appointment look like a
 * project.
 *
 * **Editing writes as you type, debounced.** There is no save button because there is nowhere for a
 * draft to live: the fields are `container.config`, the platform's rule for such things is
 * last-write-wins, and a form that holds unsaved state is a form that loses it when a pane is split.
 * What that costs is honest to say: two people editing one event at the same moment do not merge,
 * the later write wins, and neither is told. That is the platform's rule for configuration, not a
 * gap this plugin invented (CLAUDE.md §4.3).
 */
const props = defineProps<{ ctx: ContainerContext }>();

const canEdit = computed(() => props.ctx.permission.value !== "view");
const locale = props.ctx.platform.locale;
const weekStartsOn = weekStartFor(locale);
/** Read once: an editor open across midnight marking the wrong day is not worth a timer. */
const today = new Date();

const title = ref(props.ctx.container.value.title);
const fields = ref<EventFields>(readEvent(props.ctx.container.value.config));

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

/**
 * A change from elsewhere — a rename in the tree, the mirror, another browser — replaces what is on
 * screen unless this instance is the one that made it. `writing` is that guard: without it, every
 * debounced write bounced back through `container` and reset the caret to the end of the field being
 * typed in.
 */
let writing = false;
watch(
    () => props.ctx.container.value,
    (container) => {
        if (writing) {
            return;
        }
        title.value = container.title;
        fields.value = readEvent(container.config);
        spread(fields.value);
    },
    { deep: true }
);

// --- writing -------------------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined;

function schedule(): void {
    if (!canEdit.value) {
        return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void write(), 400);
}

async function write(): Promise<void> {
    writing = true;
    try {
        await props.ctx.containers.update(props.ctx.containerId, {
            title: title.value.trim() || "Untitled event",
            config: eventConfig(fields.value)
        });
        // Changing the date changes where the entry belongs. Filing is done here, after the write,
        // rather than as part of it: the value is saved either way, and a move that fails must not
        // look like an edit that was lost.
        await refile(props.ctx.containers, props.ctx.container.value, fields.value, locale);
    } catch (error) {
        props.ctx.ui.toast("Could not save the event", { kind: "error", description: String(error) });
    } finally {
        // One tick after the write, so the `containerChanged` frame it causes is the one ignored.
        setTimeout(() => (writing = false), 50);
    }
}

props.ctx.onDispose(() => {
    clearTimeout(timer);
    if (canEdit.value) {
        void write();
    }
});

// --- the notes, which are a page (ADR 0024) -------------------------------------------------------

/**
 * Carrying the old inline notes into the document.
 *
 * Two callers write `config.notes` and neither of them has an editor: the invitation reader, which
 * files a mail's description with the event it made, and the agent, whose `edit` schema still names
 * the field. Plus every event written before the notes were a page. So on opening, anything left in
 * there is moved — appended to the document if there is one, seeded into a new one if there is not —
 * and the field is cleared, which is what makes this run once per event rather than on every open.
 *
 * A failure leaves both halves as they were, so the next opening tries again. What must not happen is
 * the clear landing without the write, and that is why the order is what it is.
 */
async function carryOldNotes(): Promise<void> {
    const stale = fields.value.notes.trim();
    if (!stale || !canEdit.value) {
        return;
    }
    try {
        let notesId = fields.value.notesId;
        if (notesId) {
            await appendProse(props.ctx, notesId, stale);
        } else {
            notesId = (
                await createProse(props.ctx, {
                    containerId: props.ctx.containerId,
                    title: "Notes",
                    seed: stale
                })
            ).id;
        }
        fields.value.notes = "";
        fields.value.notesId = notesId;
        await write();
    } catch (error) {
        props.ctx.log.warn("could not move this event's notes into a document", { error: String(error) });
    }
}

onMounted(() => void carryOldNotes());

/** The page was made, or emptied and taken away: either way the event records where it is. */
function rememberNotes(id: string | null): void {
    fields.value.notesId = id;
    void write();
}

/** Re-reads the four inputs into the stored shape. All-day events keep dates and drop the clock. */
function gather(): void {
    if (fields.value.allDay) {
        fields.value.start = startDay.value;
        fields.value.end = endDay.value < startDay.value ? startDay.value : endDay.value;
    } else {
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
    schedule();
}

function toggleAllDay(value: boolean): void {
    fields.value.allDay = value;
    gather();
}

const summary = computed(() => formatWhen(fields.value, locale));
</script>

<template>
    <div class="event">
        <input
            v-model="title"
            class="event-title"
            type="text"
            :readonly="!canEdit"
            aria-label="Title"
            placeholder="Untitled event"
            @input="schedule"
        />

        <p class="event-summary">{{ summary }}</p>

        <div class="event-fields">
            <Label class="event-check font-normal">
                <Checkbox
                    :model-value="fields.allDay"
                    :disabled="!canEdit"
                    @update:model-value="toggleAllDay(!fields.allDay)"
                />
                All day
            </Label>

            <div class="event-row">
                <Field class="event-label">
                    <FieldLabel>Starts</FieldLabel>
                    <DateField
                        v-model="startDay"
                        :today="today"
                        :week-starts-on="weekStartsOn"
                        :locale="locale"
                        :disabled="!canEdit"
                        label="Start day"
                        @update:model-value="gather"
                    />
                </Field>
                <TimeField
                    v-if="!fields.allDay"
                    v-model="startTime"
                    :locale="locale"
                    :disabled="!canEdit"
                    label="Start time"
                    @update:model-value="gather"
                />
            </div>

            <div class="event-row">
                <Field class="event-label">
                    <FieldLabel>Ends</FieldLabel>
                    <DateField
                        v-model="endDay"
                        :today="today"
                        :week-starts-on="weekStartsOn"
                        :locale="locale"
                        :disabled="!canEdit"
                        label="End day"
                        @update:model-value="gather"
                    />
                </Field>
                <TimeField
                    v-if="!fields.allDay"
                    v-model="endTime"
                    :locale="locale"
                    :disabled="!canEdit"
                    label="End time"
                    @update:model-value="gather"
                />
            </div>

            <Field class="event-label">
                <FieldLabel html-for="event-where">Where</FieldLabel>
                <Input
                    id="event-where"
                    v-model="fields.location"
                    type="text"
                    :readonly="!canEdit"
                    placeholder="A room, a link, nothing"
                    @input="schedule"
                />
            </Field>

            <!-- The one field of an appointment that is prose, and therefore a page of its own
                 (ADR 0024): an agenda, a list of what to bring, the paper being discussed embedded
                 where it is being discussed. It appears in the tree once there is something on it. -->
            <Field class="event-label">
                <FieldLabel>Notes</FieldLabel>
                <ProseField
                    :ctx="ctx"
                    title="Notes"
                    :known-id="fields.notesId ?? undefined"
                    :editable="canEdit"
                    add-label="Add notes"
                    @created="rememberNotes"
                    @removed="rememberNotes(null)"
                />
            </Field>
        </div>

        <p v-if="fields.source" class="event-source">
            From
            <Button variant="outline" size="sm" type="button" @click="ctx.ui.open(fields.source!)">
                the message it came from
            </Button>
        </p>
    </div>
</template>
