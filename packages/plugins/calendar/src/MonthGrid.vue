<script setup lang="ts">
import { type CalendarEntry } from "./events";
import { anchorOf, type Draft, type MenuRequest } from "./interaction";
import {
    allDayRange,
    formatWhen,
    layOutWeek,
    monthGrid,
    sameDay,
    startsAt,
    timedRange,
    type EventFields,
    type WeekSegment
} from "./model";
import { computed, onBeforeUnmount, ref, watch } from "vue";

/**
 * The month (§7.9). Six weeks of day cells, with what happens on them drawn across the top of them.
 *
 * **An entry is one bar, not one chip per day it touches.** A conference from Tuesday to Thursday is
 * a single thing, and a month that repeats its title in three cells is a month where nothing tells
 * you whether that is one conference or three meetings with the same name. So a week is laid out as
 * lanes ({@link layOutWeek}) and a bar spans the columns it covers; the only cut is at the week
 * boundary, which the grid cannot draw around, and the halves are drawn flat against that edge to
 * say so.
 *
 * That lane is also why the cells cannot own their contents: a run reserves its row for its whole
 * width, so the second line of Wednesday belongs to whatever crossed it, not to Wednesday.
 */
const props = defineProps<{
    entries: CalendarEntry[];
    anchor: Date;
    today: Date;
    weekStartsOn: number;
    locale: string;
    canEdit: boolean;
}>();

const emit = defineEmits<{
    open: [id: string];
    day: [day: Date];
    draft: [draft: Draft];
    menu: [request: MenuRequest];
    step: [direction: -1 | 1];
}>();

const weeks = computed(() => monthGrid(props.anchor, props.weekStartsOn));

const weekdayNames = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { weekday: "short" });
    return weeks.value[0].map((day) => format.format(day));
});

const dayNumber = new Intl.NumberFormat();

const layouts = computed(() => weeks.value.map((week) => layOutWeek(props.entries, week)));

function isOtherMonth(day: Date): boolean {
    return day.getMonth() !== props.anchor.getMonth();
}

function segmentTime(entry: CalendarEntry): string {
    if (entry.fields.allDay) {
        return "";
    }
    return new Intl.DateTimeFormat(props.locale, { hour: "2-digit", minute: "2-digit" }).format(startsAt(entry.fields));
}

function segmentLabel(entry: CalendarEntry): string {
    return `${entry.title} — ${formatWhen(entry.fields, props.locale)}`;
}

// --- how many lanes fit --------------------------------------------------------------------------

/**
 * The lanes a week row has room for, measured rather than assumed.
 *
 * The rows share whatever height the pane has, so the honest number changes with the window: three
 * lanes in a half-height pane and eight in a maximised one. A fixed "show 3 and hide the rest" wastes
 * two thirds of a tall month, which is the one thing a month view is for.
 */
const laneHeight = 19;
const headHeight = 24;
const grid = ref<HTMLElement>();
const laneRoom = ref(3);

const observer = new ResizeObserver(() => {
    const week = grid.value?.querySelector<HTMLElement>(".month-week");
    if (week) {
        laneRoom.value = Math.max(Math.floor((week.clientHeight - headHeight) / laneHeight), 1);
    }
});

watch(grid, (element, _previous, onCleanup) => {
    if (element) {
        observer.observe(element);
        onCleanup(() => observer.unobserve(element));
    }
});

onBeforeUnmount(() => observer.disconnect());

/**
 * Where the visible lanes stop for a given week. When something would be cut off, the last row is
 * given up to the "n more" buttons instead — a count that is itself hidden helps nobody.
 */
function laneLimit(segments: WeekSegment<CalendarEntry>[]): number {
    const deepest = segments.reduce((lanes, segment) => Math.max(lanes, segment.lane + 1), 0);
    return deepest <= laneRoom.value ? laneRoom.value : Math.max(laneRoom.value - 1, 1);
}

function visible(segments: WeekSegment<CalendarEntry>[]): WeekSegment<CalendarEntry>[] {
    const limit = laneLimit(segments);
    return segments.filter((segment) => segment.lane < limit);
}

/** How many of `day`'s entries did not fit, by column, so the cell can say so. */
function hiddenOn(segments: WeekSegment<CalendarEntry>[], index: number): number {
    const limit = laneLimit(segments);
    return segments.filter(
        (segment) => segment.lane >= limit && segment.startIndex <= index && segment.endIndex >= index
    ).length;
}

// --- drawing a span ------------------------------------------------------------------------------

/**
 * The days being dragged over, if any. A click is the degenerate case — press and release on one
 * cell — which is why there is no separate click handler: both end in the same popup, over one day
 * or over nine.
 */
const drag = ref<{ from: Date; to: Date } | null>(null);

const selected = computed(() => {
    const range = drag.value;
    if (!range) {
        return null;
    }
    const first = Math.min(range.from.getTime(), range.to.getTime());
    const last = Math.max(range.from.getTime(), range.to.getTime());
    return { first, last };
});

function isSelected(day: Date): boolean {
    const range = selected.value;
    return range ? day.getTime() >= range.first && day.getTime() <= range.last : false;
}

function beginDrag(day: Date, event: PointerEvent): void {
    if (!props.canEdit || event.button !== 0) {
        return;
    }
    // A touch drag would otherwise be captured by the cell it started in, and no other cell would
    // ever hear about the pointer crossing it.
    const target = event.target as Element;
    if (target.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture(event.pointerId);
    }
    drag.value = { from: day, to: day };
}

function extendDrag(day: Date): void {
    if (drag.value) {
        drag.value = { from: drag.value.from, to: day };
    }
}

/** Extends by hit-testing rather than by `pointerenter`, so a pen or a finger drags as a mouse does. */
function trackDrag(event: PointerEvent): void {
    if (!drag.value) {
        return;
    }
    const cell = (event.target as Element | null)?.closest?.("[data-day]") as HTMLElement | null;
    const stamp = cell?.dataset.day;
    if (stamp) {
        extendDrag(new Date(Number(stamp)));
    }
}

/**
 * What a span of days means.
 *
 * One day is an appointment on it — the morning hour every calendar defaults to, because "the 20th"
 * on its own is far more often a meeting than a day off. Two or more is an all-day run, which is the
 * only thing dragging across a week can sensibly mean.
 */
function draftFields(from: Date, to: Date): EventFields {
    if (!sameDay(from, to)) {
        return allDayRange(from, to);
    }
    const start = new Date(from);
    start.setHours(9, 0, 0, 0);
    const end = new Date(start);
    end.setHours(10);
    return timedRange(start, end);
}

function endDrag(event: PointerEvent): void {
    const range = drag.value;
    drag.value = null;
    if (range) {
        emit("draft", { fields: draftFields(range.from, range.to), at: anchorOf(event) });
    }
}

/** The cell's own button, for the keyboard and for anyone who would rather aim at a target than drag. */
function addOn(day: Date, event: MouseEvent): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    emit("draft", { fields: draftFields(day, day), at: { x: rect.left, y: rect.bottom } });
}

// Released anywhere: a drag that ends outside the grid still means the span it covered, and one that
// ends over the shell's chrome must not leave the grid thinking a button is still down.
window.addEventListener("pointerup", endDrag);
onBeforeUnmount(() => window.removeEventListener("pointerup", endDrag));

// --- the wheel -----------------------------------------------------------------------------------

/**
 * Wheeling over the month pages it, the way scrolling a list moves the list.
 *
 * Two things stop it being a nuisance. The rows scroll natively when the pane is too short for them,
 * so the wheel is only borrowed once that scroll is at its end — otherwise paging would fight with
 * reading. And a threshold with a cooldown turns a trackpad's stream of small deltas into one month
 * per flick, rather than the four or five a raw `deltaY` would step through.
 */
const wheelThreshold = 40;
const wheelCooldown = 220;
let travelled = 0;
let steppedAt = 0;

function onWheel(event: WheelEvent): void {
    const element = event.currentTarget as HTMLElement;
    const scrollable = element.scrollHeight - element.clientHeight > 1;
    if (scrollable) {
        const atTop = element.scrollTop <= 0;
        const atBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
        if (event.deltaY < 0 ? !atTop : !atBottom) {
            travelled = 0;
            return;
        }
    }
    event.preventDefault();

    const now = event.timeStamp;
    if (now - steppedAt < wheelCooldown) {
        return;
    }
    travelled += event.deltaY;
    if (Math.abs(travelled) < wheelThreshold) {
        return;
    }
    emit("step", travelled > 0 ? 1 : -1);
    travelled = 0;
    steppedAt = now;
}

// --- menus ---------------------------------------------------------------------------------------

function openDayMenu(day: Date, event: MouseEvent): void {
    emit("menu", { target: { kind: "slot", at: day, allDay: true }, at: anchorOf(event) });
}

function openEntryMenu(entry: CalendarEntry, event: MouseEvent): void {
    emit("menu", { target: { kind: "event", entry }, at: anchorOf(event) });
}
</script>

<template>
    <div class="month">
        <div class="month-weekdays">
            <div v-for="name in weekdayNames" :key="name" class="month-weekday">{{ name }}</div>
        </div>
        <div ref="grid" class="month-grid" :class="{ 'is-dragging': !!drag }" @wheel="onWheel">
            <div v-for="(week, weekIndex) in weeks" :key="weekIndex" class="month-week">
                <div class="month-week-cells" @pointermove="trackDrag">
                    <div
                        v-for="day in week"
                        :key="day.toISOString()"
                        class="month-cell"
                        :class="{
                            'is-other-month': isOtherMonth(day),
                            'is-today': sameDay(day, today),
                            'is-selected': isSelected(day),
                            'is-editable': canEdit
                        }"
                        :data-day="day.getTime()"
                        @pointerdown="beginDrag(day, $event)"
                        @pointerenter="extendDrag(day)"
                        @contextmenu.prevent.stop="openDayMenu(day, $event)"
                    >
                        <div class="month-cell-head">
                            <button
                                class="month-daynumber"
                                type="button"
                                @pointerdown.stop
                                @click.stop="emit('day', day)"
                            >
                                {{ dayNumber.format(day.getDate()) }}
                            </button>
                            <button
                                v-if="canEdit"
                                class="month-add"
                                type="button"
                                :aria-label="`New event on ${day.toDateString()}`"
                                data-tip="New event"
                                @pointerdown.stop
                                @click.stop="addOn(day, $event)"
                            >
                                +
                            </button>
                        </div>
                    </div>
                </div>

                <!--
                    The bars, in their own layer above the cells: a run belongs to the week rather
                    than to any one of the days under it, and only a layer that spans the row can be
                    given a column span at all.
                -->
                <div class="month-week-lanes">
                    <button
                        v-for="segment in visible(layouts[weekIndex])"
                        :key="segment.entry.container.id"
                        class="chip"
                        :class="{
                            'is-allday': segment.entry.fields.allDay,
                            'is-span': segment.endIndex > segment.startIndex,
                            'is-continued-before': segment.continuesBefore,
                            'is-continued-after': segment.continuesAfter
                        }"
                        type="button"
                        :style="{
                            gridColumn: `${segment.startIndex + 1} / span ${segment.endIndex - segment.startIndex + 1}`,
                            gridRow: segment.lane + 1
                        }"
                        :title="segmentLabel(segment.entry)"
                        @pointerdown.stop
                        @click.stop="emit('open', segment.entry.container.id)"
                        @contextmenu.prevent.stop="openEntryMenu(segment.entry, $event)"
                    >
                        <span v-if="segmentTime(segment.entry)" class="chip-time">
                            {{ segmentTime(segment.entry) }}
                        </span>
                        <span class="chip-title">{{ segment.entry.title }}</span>
                    </button>

                    <button
                        v-for="(day, dayIndex) in week"
                        v-show="hiddenOn(layouts[weekIndex], dayIndex) > 0"
                        :key="`more-${day.toISOString()}`"
                        class="month-more"
                        type="button"
                        :style="{ gridColumn: dayIndex + 1, gridRow: laneLimit(layouts[weekIndex]) + 1 }"
                        @pointerdown.stop
                        @click.stop="emit('day', day)"
                    >
                        {{ hiddenOn(layouts[weekIndex], dayIndex) }} more
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>
