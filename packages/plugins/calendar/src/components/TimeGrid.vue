<script setup lang="ts">
import { entriesOn, entryKey, type CalendarEntry } from "../lib/events";
import { chipClass, CHIP_TITLE } from "../lib/chip";
import { ScrollArea } from "@note/ui/scroll-area";
import {
    anchorOf,
    untitled,
    watchTap,
    type Anchor,
    type Draft,
    type MenuRequest,
    type Pending
} from "../lib/interaction";
import { usesTwelveHourClock } from "@note/ui/date-time";
import {
    allDayRange,
    dayPlacement,
    endsAt,
    formatWhen,
    isCancelled,
    layOutDay,
    occursOn,
    sameDay,
    snapTime,
    startOfDay,
    startsAt,
    timedRange
} from "../lib/model";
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
    /** The container whose card is open, marked on every chip and block it draws until the card closes. */
    selected?: string | null;
}>();

const emit = defineEmits<{
    open: [id: string, at: Anchor];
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

/**
 * Each day's timed blocks with where they are drawn: down the column by time, and across it by
 * `layOutDay`, so that overlapping events stand side by side instead of on top of one another.
 * The inline left and right override `BLOCK_BASE`'s, keeping its hair of air on either side.
 */
const timedBlocks = computed(() =>
    props.days.map((day) => {
        const entries = timedOn(day);
        const placements = entries.map((entry) => dayPlacement(entry.fields, day));
        const columns = layOutDay(placements);
        return entries.map((entry, index) => {
            const { top, height } = placements[index]!;
            const { left, width } = columns[index]!;
            return {
                entry,
                style: {
                    top: `${top * 100}%`,
                    height: `${height * 100}%`,
                    left: `calc(${left * 100}% + 0.125rem)`,
                    right: `calc(${(1 - left - width) * 100}% + 0.125rem)`
                }
            };
        });
    })
);

/**
 * The label on a block and on an all-day chip, and the only place a cancellation is said in words.
 *
 * Grey and a line through it is what a reader sees at a glance, and it is not something a screen
 * reader can announce — this string is the accessible name of the button.
 */
function blockLabel(entry: CalendarEntry): string {
    const when = formatWhen(entry.fields, props.locale);
    return isCancelled(entry.fields) ? `${entry.title} — ${when} (cancelled)` : `${entry.title} — ${when}`;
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
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const at = timeAt(day, event.clientY, rect);
    if (event.pointerType === "touch") {
        // A finger scrolls the hours; only a tap makes an event, an hour from where it landed.
        watchTap(event, (up) =>
            emit("draft", { title: "", fields: timedRange(at, new Date(at.getTime() + 3_600_000)), at: anchorOf(up) })
        );
        return;
    }
    columnRect = rect;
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

/** The browser took the pointer away — a pen's scroll, a window losing focus: nothing was drawn. */
function cancelDrag(): void {
    drag.value = null;
    columnRect = null;
    bandDrag.value = null;
}

window.addEventListener("pointermove", trackDrag);
window.addEventListener("pointerup", endDrag);
window.addEventListener("pointercancel", cancelDrag);
onBeforeUnmount(() => {
    window.removeEventListener("pointermove", trackDrag);
    window.removeEventListener("pointerup", endDrag);
    window.removeEventListener("pointercancel", cancelDrag);
});

// --- the all-day band ----------------------------------------------------------------------------

const bandDrag = ref<{ from: Date; to: Date } | null>(null);

function beginBandDrag(day: Date, event: PointerEvent): void {
    if (!props.canEdit || event.button !== 0) {
        return;
    }
    if (event.pointerType === "touch") {
        watchTap(event, (up) => emit("draft", { title: "", fields: allDayRange(day, day), at: anchorOf(up) }));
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

/**
 * The three rows of this view — the day headings, the all-day band and the hours — are one grid each
 * and have to agree on where Tuesday is, so the track is stated once.
 *
 * It used to be `repeat(var(--columns, 7), …)` and nothing ever set `--columns`; the day view is the
 * `is-single` case below, which is a different track and not a different count. The property is gone
 * rather than kept as a hook nobody used.
 */
const single = computed(() => props.days.length === 1);
const track = computed(() =>
    single.value ? "grid-cols-[3.5rem_minmax(0,1fr)]" : "grid-cols-[3.5rem_repeat(7,minmax(0,1fr))]"
);

/**
 * Today's column is tinted so the eye finds it from across the room without reading the headings —
 * except in the day view, where today is the only column there is and a tinted pane says nothing.
 */
function tinted(day: Date): boolean {
    return sameDay(day, props.today) && !single.value;
}

/** An event on the hour grid: absolutely positioned from arithmetic, and filled. */
const BLOCK_BASE =
    "absolute right-0.5 left-0.5 flex cursor-pointer flex-col gap-[0.0625rem] overflow-hidden " +
    "rounded-[calc(var(--radius)-4px)] border-0 px-[0.3125rem] py-0.5 text-left " +
    "font-[inherit] text-[0.75rem]";

/**
 * A block's colour, decided by an `if` for the same reason `chipClass` decides a chip's: three states
 * have an opinion about the background, and stacking utilities for one property leaves the outcome to
 * the order Tailwind emits them in rather than the order they are written.
 *
 * It is here rather than in `chip.ts` because a block is not a chip — it is the shape only the hour
 * grid draws, and this is the only template that draws it. Every utility is still written out whole:
 * Tailwind scans this file as source text and emits nothing for a class assembled at runtime.
 */
function blockClass(state: { pending?: boolean; cancelled?: boolean; selected?: boolean } = {}): string {
    // The open card's block turns the theme colour, for the reason `chipClass` gives for a filled bar.
    const fill = state.selected ? " bg-brand text-brand-foreground" : " bg-primary text-primary-foreground";
    if (state.pending) {
        // The finished block, ringed to say it is not saved yet, and taking no pointers so the drag
        // drawing it goes on being drawn.
        return (
            BLOCK_BASE +
            " pointer-events-none cursor-default bg-[color-mix(in_oklch,var(--primary)_78%,transparent)]" +
            " text-primary-foreground outline-1 outline-dashed -outline-offset-1" +
            " outline-[color-mix(in_oklch,var(--primary-foreground)_70%,transparent)]"
        );
    }
    if (state.cancelled) {
        /*
         * Called off, and still occupying its hours — the same grey wash and the same line through it
         * that the month's bars and the all-day chips get, because it is one event and switching view
         * must not change what it looks like.
         *
         * The outline is what a chip does not need: a block is a rectangle drawn over an hour grid,
         * and a pale wash with no edge on top of the hour lines reads as a tint on the column rather
         * than as something on it.
         */
        return (
            BLOCK_BASE +
            " bg-[color-mix(in_oklch,var(--muted-foreground)_20%,transparent)] text-muted-foreground" +
            " line-through decoration-1 outline-1 -outline-offset-1" +
            " outline-[color-mix(in_oklch,var(--muted-foreground)_35%,transparent)]" +
            (state.selected ? " ring-1 ring-inset ring-brand" : "")
        );
    }
    return BLOCK_BASE + fill;
}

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
    <!-- Chrome, not text, for the reason `MonthGrid` states: the whole grid is a pointer surface, and
         the selection a drag paints starts before the drag does. -->
    <div
        class="flex min-h-0 flex-1 flex-col select-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none]"
    >
        <div class="grid" :class="track">
            <div class="px-2 py-1 text-right text-[0.6875rem] text-muted-foreground"></div>
            <!-- The weekday quietly over the number, and today's number in the same filled disc the
                 month view uses: one mark across the plugin rather than an emphasis per view. -->
            <div
                v-for="(day, index) in days"
                :key="day.toISOString()"
                class="group flex flex-col items-center gap-[0.0625rem] border-l border-border px-2 py-1.5 text-center text-[0.75rem] font-medium text-muted-foreground"
                :data-today="sameDay(day, today) ? '' : undefined"
            >
                <span class="text-[0.6875rem] tracking-[0.04em] uppercase">{{ dayLabels[index].weekday }}</span>
                <span
                    class="inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-[0.9375rem] font-semibold tabular-nums text-foreground group-data-[today]:bg-primary group-data-[today]:text-primary-foreground"
                >
                    {{ dayLabels[index].number }}
                </span>
            </div>
        </div>

        <div class="grid min-h-7 border-y border-border" :class="track">
            <div class="px-2 py-1 text-right text-[0.6875rem] text-muted-foreground">All day</div>
            <div
                v-for="(day, index) in days"
                :key="day.toISOString()"
                class="flex min-w-0 flex-col gap-0.5 border-l border-border p-0.5"
                :class="[
                    canEdit && 'cursor-cell',
                    tinted(day) && 'bg-[color-mix(in_oklch,var(--primary)_6%,transparent)]'
                ]"
                :data-day="day.getTime()"
                @pointerdown="beginBandDrag(day, $event)"
                @pointerenter="extendBandDrag(day)"
                @contextmenu.prevent.stop="openBandMenu(day, $event)"
            >
                <button
                    v-for="entry in allDayOn(day)"
                    :key="entryKey(entry)"
                    :data-entry="entry.container.id"
                    :class="
                        chipClass({
                            filled: true,
                            cancelled: isCancelled(entry.fields),
                            selected: entry.container.id === props.selected
                        })
                    "
                    :data-selected="entry.container.id === props.selected ? '' : undefined"
                    type="button"
                    :data-cancelled="isCancelled(entry.fields) ? '' : undefined"
                    :title="blockLabel(entry)"
                    @pointerdown.stop
                    @click.stop="emit('open', entry.container.id, anchorOf($event))"
                    @contextmenu.prevent.stop="openEntryMenu(entry, $event)"
                >
                    <span :class="CHIP_TITLE">{{ entry.title }}</span>
                </button>

                <div v-if="previewChips[index]" data-pending :class="chipClass({ filled: true, pending: true })">
                    <span :class="CHIP_TITLE">{{ previewChips[index] }}</span>
                </div>
            </div>
        </div>

        <!-- The hours scroll; the day headings and the all-day band above them do not. -->
        <ScrollArea class="scroll-area-fill flex min-h-0 flex-1 flex-col">
            <div ref="body" class="grid min-h-0 flex-1" :class="track">
                <!-- An hour's label sits *on* its line, so half of it is above the row it belongs to
                     — except the first, whose line is the top of the scroller and which would be
                     clipped by it. -->
                <div class="flex flex-col">
                    <div
                        v-for="(label, hour) in hourLabels"
                        :key="hour"
                        class="relative h-12 pr-2 text-right text-[0.6875rem] text-muted-foreground [&>span]:relative [&>span]:-top-[0.5em] first:[&>span]:top-0"
                    >
                        <span>{{ label }}</span>
                    </div>
                </div>
                <div
                    v-for="(day, index) in days"
                    :key="day.toISOString()"
                    class="relative border-l border-border"
                    :class="[
                        canEdit && 'cursor-cell',
                        tinted(day) && 'bg-[color-mix(in_oklch,var(--primary)_6%,transparent)]'
                    ]"
                    @pointerdown="beginDrag(day, $event)"
                    @contextmenu.prevent.stop="openColumnMenu(day, $event)"
                >
                    <!-- The hours are lines, not targets: a drag has to be able to stop at half past,
                         so the column takes the pointer and works the time out from where in it the
                         pointer is — which is also why these must not swallow it on the way up. -->
                    <div
                        v-for="hour in hours"
                        :key="hour"
                        class="pointer-events-none h-12 border-t border-[color-mix(in_oklch,var(--border)_60%,transparent)]"
                    ></div>

                    <button
                        v-for="{ entry, style } in timedBlocks[index]"
                        :key="entryKey(entry)"
                        :data-entry="entry.container.id"
                        :class="
                            blockClass({
                                cancelled: isCancelled(entry.fields),
                                selected: entry.container.id === props.selected
                            })
                        "
                        :data-selected="entry.container.id === props.selected ? '' : undefined"
                        type="button"
                        :data-cancelled="isCancelled(entry.fields) ? '' : undefined"
                        :style="style"
                        :title="blockLabel(entry)"
                        @pointerdown.stop
                        @click.stop="emit('open', entry.container.id, anchorOf($event))"
                        @contextmenu.prevent.stop="openEntryMenu(entry, $event)"
                    >
                        <span class="tabular-nums opacity-85">{{ startLabel(entry) }}</span>
                        <span class="overflow-hidden text-ellipsis whitespace-nowrap">{{ entry.title }}</span>
                    </button>

                    <!-- The same block it will be once it is saved, drawn from the first pointer
                         move, and ringed to say it is not saved yet. -->
                    <div
                        v-if="previewBlocks[index]"
                        data-pending
                        :class="blockClass({ pending: true })"
                        :style="previewBlocks[index]!.style"
                    >
                        <span class="tabular-nums opacity-85">{{ previewBlocks[index]!.label }}</span>
                        <span class="overflow-hidden text-ellipsis whitespace-nowrap">
                            {{ previewBlocks[index]!.title }}
                        </span>
                    </div>

                    <div v-if="showsNow(day)" class="grid-now" :style="{ top: `${nowOffset}%` }"></div>
                </div>
            </div>
        </ScrollArea>
    </div>
</template>

<style scoped>
/*
 * The line across today's column, and the knob on the left end of it.
 *
 * A hairline alone is easy to mistake for one more hour rule, especially where it lands on top of
 * one; the dot is what says this line is the clock. A pseudo-element, so it has to be a rule — but it
 * belongs here rather than in the plugin's stylesheet, because `.grid-now` exists in exactly one
 * template and this is it. `top` is inline, set from the time of day.
 */
.grid-now {
    position: absolute;
    right: 0;
    left: 0;
    height: 0;
    border-top: 2px solid var(--destructive);
    pointer-events: none;
}

.grid-now::before {
    content: "";
    position: absolute;
    top: -4px;
    left: -3px;
    width: 7px;
    height: 7px;
    background: var(--destructive);
    border-radius: 999px;
}
</style>
