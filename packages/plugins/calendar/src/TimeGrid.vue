<script setup lang="ts">
import { entriesOn, type CalendarEntry } from "./events";
import { ScrollArea } from "@note/ui/scroll-area";
import { anchorOf, untitled, type Draft, type MenuRequest, type Pending } from "./interaction";
import { usesTwelveHourClock } from "./locale";
import {
    allDayRange,
    dayPlacement,
    endsAt,
    formatWhen,
    occursOn,
    sameDay,
    snapTime,
    startOfDay,
    startsAt,
    timedRange
} from "./model";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

/**
 * The week and the day (§7.9) — the same grid with one column or seven, because they differ in
 * nothing else and two components would drift apart within a milestone.
 *
 * All-day entries sit in a band above the hours rather than being stretched down the column: an
 * event with no time is not "midnight to midnight", and drawing it as a full-height block would bury
 * the timed events it shares a day with.
 */
const props = defineProps<{
    entries: CalendarEntry[];
    /** The event being written, drawn where it will be until it is saved or abandoned. */
    pending: Pending | null;
    days: Date[];
    today: Date;
    now: Date;
    locale: string;
    canEdit: boolean;
}>();

const emit = defineEmits<{
    open: [id: string];
    draft: [draft: Draft];
    menu: [request: MenuRequest];
}>();

const hours = Array.from({ length: 24 }, (_, hour) => hour);

/** What a drag snaps to. Quarter hours: fine enough for a 45-minute call, coarse enough to hit. */
const snapMinutes = 15;

const hourLabels = computed(() => {
    const twelve = usesTwelveHourClock(props.locale);
    const format = new Intl.DateTimeFormat(props.locale, { hour: "numeric", hour12: twelve });
    return hours.map((hour) => format.format(new Date(2026, 0, 1, hour, 0, 0)));
});

/**
 * The head of a column, as two things rather than one string.
 *
 * "Mon 17" in one run of small grey text makes every day look alike; what a reader is scanning for is
 * the number, and today's number is what they are scanning for hardest. Split, the weekday can stay
 * quiet above a figure that is big enough to find — and today's can be the same filled disc the month
 * view marks it with, instead of the slightly bolder grey it used to be.
 */
const dayLabels = computed(() => {
    const weekday = new Intl.DateTimeFormat(props.locale, { weekday: "short" });
    const number = new Intl.NumberFormat(props.locale);
    return props.days.map((day) => ({ weekday: weekday.format(day), number: number.format(day.getDate()) }));
});

function timedOn(day: Date): CalendarEntry[] {
    return entriesOn(props.entries, day).filter((entry) => !entry.fields.allDay);
}

function allDayOn(day: Date): CalendarEntry[] {
    return entriesOn(props.entries, day).filter((entry) => entry.fields.allDay);
}

function blockStyle(entry: CalendarEntry, day: Date): Record<string, string> {
    const { top, height } = dayPlacement(entry.fields, day);
    return { top: `${top * 100}%`, height: `${height * 100}%` };
}

function blockLabel(entry: CalendarEntry): string {
    return `${entry.title} — ${formatWhen(entry.fields, props.locale)}`;
}

function startLabel(entry: CalendarEntry): string {
    return new Intl.DateTimeFormat(props.locale, { hour: "2-digit", minute: "2-digit" }).format(startsAt(entry.fields));
}

const timeLabel = computed(() => new Intl.DateTimeFormat(props.locale, { hour: "2-digit", minute: "2-digit" }));

/** The red line: where "now" is in today's column, as a percentage of the day. */
const nowOffset = computed(() => {
    const from = startOfDay(props.now).getTime();
    return ((props.now.getTime() - from) / (24 * 60 * 60 * 1000)) * 100;
});

function showsNow(day: Date): boolean {
    return sameDay(day, props.now);
}

// --- drawing a span over the hours ---------------------------------------------------------------

/**
 * The time a pointer is over, from where it is in the column rather than from which hour box it
 * landed in.
 *
 * The grid is drawn as 24 boxes, but a drag is continuous and has to be able to stop at half past —
 * so the boxes are lines now, and the arithmetic is done against the column itself.
 */
function timeAt(day: Date, clientY: number, rect: DOMRect): Date {
    const fraction = Math.min(Math.max((clientY - rect.top) / rect.height, 0), 1);
    const at = startOfDay(day);
    at.setMinutes(Math.round(fraction * 24 * 60));
    return snapTime(at, snapMinutes);
}

const drag = ref<{ day: Date; from: Date; to: Date } | null>(null);
let columnRect: DOMRect | null = null;

function beginDrag(day: Date, event: PointerEvent): void {
    if (!props.canEdit || event.button !== 0) {
        return;
    }
    const target = event.target as Element;
    if (target.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture(event.pointerId);
    }
    columnRect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const at = timeAt(day, event.clientY, columnRect);
    drag.value = { day, from: at, to: at };
}

/**
 * Extends in time only, never across columns: dragging from Tuesday into Wednesday almost always
 * means the pointer wandered, and a two-day appointment is a thing you say in the popup rather than
 * something to be created by an unsteady hand.
 */
function trackDrag(event: PointerEvent): void {
    if (!drag.value || !columnRect) {
        return;
    }
    drag.value = { ...drag.value, to: timeAt(drag.value.day, event.clientY, columnRect) };
}

function endDrag(event: PointerEvent): void {
    const range = drag.value;
    drag.value = null;
    columnRect = null;
    if (!range) {
        return;
    }
    // A press and release in one place is a click, and means the hour it landed on.
    const to = range.from.getTime() === range.to.getTime() ? new Date(range.from.getTime() + 3_600_000) : range.to;
    emit("draft", { title: "", fields: timedRange(range.from, to), at: anchorOf(event) });
}

window.addEventListener("pointermove", trackDrag);
window.addEventListener("pointerup", endDrag);
onBeforeUnmount(() => {
    window.removeEventListener("pointermove", trackDrag);
    window.removeEventListener("pointerup", endDrag);
});

// --- the all-day band ----------------------------------------------------------------------------

const bandDrag = ref<{ from: Date; to: Date } | null>(null);

function beginBandDrag(day: Date, event: PointerEvent): void {
    if (!props.canEdit || event.button !== 0) {
        return;
    }
    const target = event.target as Element;
    if (target.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture(event.pointerId);
    }
    bandDrag.value = { from: day, to: day };
}

function extendBandDrag(day: Date): void {
    if (bandDrag.value) {
        bandDrag.value = { from: bandDrag.value.from, to: day };
    }
}

function endBandDrag(event: PointerEvent): void {
    const range = bandDrag.value;
    bandDrag.value = null;
    if (range) {
        emit("draft", { title: "", fields: allDayRange(range.from, range.to), at: anchorOf(event) });
    }
}

window.addEventListener("pointerup", endBandDrag);
onBeforeUnmount(() => window.removeEventListener("pointerup", endBandDrag));

// --- the event being written ----------------------------------------------------------------------

/**
 * The span under the pointer while it is being drawn, and then whatever the popup is holding open —
 * the same block, in the same place, until it is saved or abandoned.
 *
 * The two drags are answered here rather than by telling the view about every pointer move, so the
 * block keeps up with the pointer without a redraw of the calendar per frame. Each produces exactly
 * what it will hand upwards on release, which is why what is drawn cannot drift from what is made.
 */
const preview = computed<Pending | null>(() => {
    const range = drag.value;
    if (range) {
        // No minimum while it is being drawn: the block is the pointer's answer, and one that refused
        // to be shorter than half an hour would sit still for the first fifteen minutes of every drag.
        return { title: "", fields: timedRange(range.from, range.to, 0) };
    }
    const band = bandDrag.value;
    if (band) {
        return { title: "", fields: allDayRange(band.from, band.to) };
    }
    return props.pending;
});

/** Where the pending block sits in each day's column, and null for the days it does not touch. */
const previewBlocks = computed(() =>
    props.days.map((day) => {
        const drawn = preview.value;
        if (!drawn || drawn.fields.allDay || !occursOn(drawn.fields, day)) {
            return null;
        }
        const { top, height } = dayPlacement(drawn.fields, day);
        return {
            style: { top: `${top * 100}%`, height: `${Math.max(height, 0.01) * 100}%` },
            label: `${timeLabel.value.format(startsAt(drawn.fields))} – ${timeLabel.value.format(endsAt(drawn.fields))}`,
            title: drawn.title || untitled
        };
    })
);

/** The same for the band above: an all-day draft is a chip on each day it covers, as it will be. */
const previewChips = computed(() =>
    props.days.map((day) => {
        const drawn = preview.value;
        return drawn && drawn.fields.allDay && occursOn(drawn.fields, day) ? drawn.title || untitled : null;
    })
);

// --- menus ---------------------------------------------------------------------------------------

function openEntryMenu(entry: CalendarEntry, event: MouseEvent): void {
    emit("menu", { target: { kind: "event", entry }, at: anchorOf(event) });
}

function openColumnMenu(day: Date, event: MouseEvent): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    emit("menu", {
        target: { kind: "slot", at: timeAt(day, event.clientY, rect), allDay: false },
        at: anchorOf(event)
    });
}

function openBandMenu(day: Date, event: MouseEvent): void {
    emit("menu", { target: { kind: "slot", at: day, allDay: true }, at: anchorOf(event) });
}

/**
 * The grid opens on the working day, not on midnight.
 *
 * A week that starts scrolled to 00:00 shows eight hours of nothing and hides every appointment
 * below the fold; every calendar there is opens somewhere around eight in the morning. An hour
 * before the earliest thing on screen, when there is one, so a 06:30 flight is not off the top.
 */
const body = ref<HTMLElement>();

onMounted(() => {
    // reka's viewport is what has the offset; `body` is the grid inside it.
    const element = body.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (!element) {
        return;
    }
    const earliest = props.days
        .flatMap((day) => timedOn(day).map((entry) => startsAt(entry.fields).getHours()))
        .reduce((lowest, hour) => Math.min(lowest, hour), 8);
    element.scrollTop = (element.scrollHeight / 24) * Math.max(earliest - 1, 0);
});
</script>

<template>
    <div class="grid" :class="{ 'is-single': days.length === 1, 'is-dragging': !!drag || !!bandDrag }">
        <div class="grid-head">
            <div class="grid-gutter-head"></div>
            <div
                v-for="(day, index) in days"
                :key="day.toISOString()"
                class="grid-dayhead"
                :class="{ 'is-today': sameDay(day, today) }"
            >
                <span class="grid-dayname">{{ dayLabels[index].weekday }}</span>
                <span class="grid-daynumber">{{ dayLabels[index].number }}</span>
            </div>
        </div>

        <div class="grid-allday">
            <div class="grid-gutter-head grid-allday-label">All day</div>
            <div
                v-for="(day, index) in days"
                :key="day.toISOString()"
                class="grid-allday-cell"
                :class="{ 'is-editable': canEdit, 'is-today': sameDay(day, today) }"
                :data-day="day.getTime()"
                @pointerdown="beginBandDrag(day, $event)"
                @pointerenter="extendBandDrag(day)"
                @contextmenu.prevent.stop="openBandMenu(day, $event)"
            >
                <button
                    v-for="entry in allDayOn(day)"
                    :key="entry.container.id"
                    class="chip is-allday"
                    type="button"
                    :title="blockLabel(entry)"
                    @pointerdown.stop
                    @click.stop="emit('open', entry.container.id)"
                    @contextmenu.prevent.stop="openEntryMenu(entry, $event)"
                >
                    <span class="chip-title">{{ entry.title }}</span>
                </button>

                <div v-if="previewChips[index]" class="chip is-allday is-pending">
                    <span class="chip-title">{{ previewChips[index] }}</span>
                </div>
            </div>
        </div>

        <!-- The hours scroll; the day headings and the all-day band above them do not. -->
        <ScrollArea class="scroll-area-fill flex min-h-0 flex-1 flex-col">
            <div ref="body" class="grid-body">
                <div class="grid-gutter">
                    <div v-for="(label, hour) in hourLabels" :key="hour" class="grid-hourlabel">
                        <span>{{ label }}</span>
                    </div>
                </div>
                <div
                    v-for="(day, index) in days"
                    :key="day.toISOString()"
                    class="grid-column"
                    :class="{ 'is-editable': canEdit, 'is-today': sameDay(day, today) }"
                    @pointerdown="beginDrag(day, $event)"
                    @contextmenu.prevent.stop="openColumnMenu(day, $event)"
                >
                    <div v-for="hour in hours" :key="hour" class="grid-hour"></div>

                    <button
                        v-for="entry in timedOn(day)"
                        :key="entry.container.id"
                        class="grid-block"
                        type="button"
                        :style="blockStyle(entry, day)"
                        :title="blockLabel(entry)"
                        @pointerdown.stop
                        @click.stop="emit('open', entry.container.id)"
                        @contextmenu.prevent.stop="openEntryMenu(entry, $event)"
                    >
                        <span class="grid-block-time">{{ startLabel(entry) }}</span>
                        <span class="grid-block-title">{{ entry.title }}</span>
                    </button>

                    <!-- The same block it will be once it is saved, drawn from the first pointer move. -->
                    <div v-if="previewBlocks[index]" class="grid-block is-pending" :style="previewBlocks[index]!.style">
                        <span class="grid-block-time">{{ previewBlocks[index]!.label }}</span>
                        <span class="grid-block-title">{{ previewBlocks[index]!.title }}</span>
                    </div>

                    <div v-if="showsNow(day)" class="grid-now" :style="{ top: `${nowOffset}%` }"></div>
                </div>
            </div>
        </ScrollArea>
    </div>
</template>
