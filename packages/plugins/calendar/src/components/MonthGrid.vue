<script setup lang="ts">
import { Plus } from "@lucide/vue";
import { Button } from "@note/ui/button";
import { entryKey, type CalendarEntry } from "../lib/events";
import { chipClass, chipTimeClass, CHIP_TITLE } from "../lib/chip";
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
import {
    allDayRange,
    formatWhen,
    isCancelled,
    layOutWeek,
    monthGrid,
    sameDay,
    startsAt,
    timedRange,
    type EventFields,
    type WeekSegment
} from "../lib/model";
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
    /** The event being written, drawn among the entries until it is saved or abandoned. */
    pending: Pending | null;
    anchor: Date;
    today: Date;
    weekStartsOn: number;
    locale: string;
    canEdit: boolean;
    /** The container whose card is open, marked on every bar it draws until the card closes. */
    selected?: string | null;
}>();

const emit = defineEmits<{
    open: [id: string, at: Anchor];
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

function isOtherMonth(day: Date): boolean {
    return day.getMonth() !== props.anchor.getMonth();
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
function laneLimit(segments: WeekSegment<Bar>[]): number {
    const deepest = segments.reduce((lanes, segment) => Math.max(lanes, segment.lane + 1), 0);
    return deepest <= laneRoom.value ? laneRoom.value : Math.max(laneRoom.value - 1, 1);
}

/** The draft is never one of the ones that did not fit: it is the one thing on screen being worked on. */
function visible(segments: WeekSegment<Bar>[]): WeekSegment<Bar>[] {
    const limit = laneLimit(segments);
    return segments.filter((segment) => segment.lane < limit || !segment.entry.source);
}

/**
 * Which row a bar is drawn on — its lane, except for a draft that landed below the fold in a crowded
 * week, which is pulled back to the last visible row. It covers a "3 more" for a moment; being unable
 * to see what you are about to create would be the worse of the two.
 */
function laneOf(segments: WeekSegment<Bar>[], segment: WeekSegment<Bar>): number {
    const limit = laneLimit(segments);
    return segment.lane < limit ? segment.lane : Math.max(limit - 1, 0);
}

/** How many of `day`'s entries did not fit, by column, so the cell can say so. */
function hiddenOn(segments: WeekSegment<Bar>[], index: number): number {
    const limit = laneLimit(segments);
    return segments.filter(
        (segment) =>
            segment.entry.source && segment.lane >= limit && segment.startIndex <= index && segment.endIndex >= index
    ).length;
}

// --- drawing a span ------------------------------------------------------------------------------

/**
 * The days being dragged over, if any. A click is the degenerate case — press and release on one
 * cell — which is why there is no separate click handler: both end in the same popup, over one day
 * or over nine.
 */
const drag = ref<{ from: Date; to: Date } | null>(null);

function beginDrag(day: Date, event: PointerEvent): void {
    if (!props.canEdit || event.button !== 0) {
        return;
    }
    if (event.pointerType === "touch") {
        // A finger scrolls the month; only a tap makes an event, on the day it landed on.
        watchTap(event, (up) => emit("draft", { title: "", fields: draftFields(day, day), at: anchorOf(up) }));
        return;
    }
    // A pen drag would otherwise be captured by the cell it started in, and no other cell would ever
    // hear about the pointer crossing it.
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
        emit("draft", { title: "", fields: draftFields(range.from, range.to), at: anchorOf(event) });
    }
}

/** The cell's own button, for the keyboard and for anyone who would rather aim at a target than drag. */
function addOn(day: Date, event: MouseEvent): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    emit("draft", { title: "", fields: draftFields(day, day), at: { x: rect.left, y: rect.bottom } });
}

// Released anywhere: a drag that ends outside the grid still means the span it covered, and one that
// ends over the shell's chrome must not leave the grid thinking a button is still down.
window.addEventListener("pointerup", endDrag);
// Taken away by the browser rather than released: nothing was chosen.
const cancelDrag = (): void => {
    drag.value = null;
};
window.addEventListener("pointercancel", cancelDrag);
onBeforeUnmount(() => {
    window.removeEventListener("pointerup", endDrag);
    window.removeEventListener("pointercancel", cancelDrag);
});

// --- what the lanes hold -------------------------------------------------------------------------

/**
 * A bar: one of the calendar's entries, or the event currently being written.
 *
 * **The draft is packed into the lanes with everything else**, rather than tinting the cells under it
 * or being drawn over the top of them. That is the whole point of showing it: a span that highlights
 * four days tells you which days, and a bar tells you what the month will look like once you agree to
 * it — including that it will have to go under the conference already running through Wednesday.
 */
interface Bar {
    /** The container, which is what `data-entry` carries and what `reveal` looks a chip up by. */
    id: string;
    /** The render key, which is per *occurrence*: a daily series is five of these in one week. */
    key: string;
    title: string;
    fields: EventFields;
    /** The container it draws, or `null` while it is still only a draft. */
    source: CalendarEntry | null;
}

/**
 * The span being drawn, or the one the popup is holding open.
 *
 * The drag is answered here rather than by telling the view about every pointer move: the bar has to
 * follow the pointer, and a round trip through the parent per `pointermove` would redraw the whole
 * calendar per frame. The two cannot disagree — the drag ends by handing this same span upwards, and
 * what comes back down is what it sent.
 */
const preview = computed<Pending | null>(() => {
    const range = drag.value;
    return range ? { title: "", fields: draftFields(range.from, range.to) } : props.pending;
});

const bars = computed<Bar[]>(() => {
    const list: Bar[] = props.entries.map((entry) => ({
        id: entry.container.id,
        key: entryKey(entry),
        title: entry.title,
        fields: entry.fields,
        source: entry
    }));
    const drawn = preview.value;
    if (drawn) {
        list.push({
            id: "pending",
            key: "pending",
            title: drawn.title || untitled,
            fields: drawn.fields,
            source: null
        });
    }
    return list;
});

const layouts = computed(() => weeks.value.map((week) => layOutWeek(bars.value, week)));

function segmentTime(bar: Bar): string {
    if (bar.fields.allDay) {
        return "";
    }
    return new Intl.DateTimeFormat(props.locale, { hour: "2-digit", minute: "2-digit" }).format(startsAt(bar.fields));
}

/**
 * The chip's tooltip, and the only place the cancellation is said in words rather than drawn.
 *
 * Grey and a line through it is what a reader sees at a glance, and it is not something a screen
 * reader can announce — the accessible name of the bar is this string.
 */
function segmentLabel(bar: Bar): string {
    const when = formatWhen(bar.fields, props.locale);
    return isCancelled(bar.fields) ? `${bar.title} — ${when} (cancelled)` : `${bar.title} — ${when}`;
}

/** The pointer goes up with the id: the card opens beside the bar, and at the pointer if it cannot. */
function openBar(bar: Bar, event: MouseEvent): void {
    if (bar.source) {
        emit("open", bar.source.container.id, anchorOf(event));
    }
}

function openBarMenu(bar: Bar, event: MouseEvent): void {
    if (bar.source) {
        emit("menu", { target: { kind: "event", entry: bar.source }, at: anchorOf(event) });
    }
}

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
    // The grid is inside a `ScrollArea` now, so the box with the offset on it is reka's viewport and
    // not the element this handler is bound to. `closest` rather than a second ref: the handler wants
    // whichever ancestor actually scrolls, and being wrong about that turns a wheel into a page turn
    // in the middle of a scroll.
    const grid = event.currentTarget as HTMLElement;
    const element = grid.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? grid;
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
</script>

<template>
    <!-- The grid is chrome, not text: every cell is a pointer target — a click to make an event, a
         drag to span days — so a drag that misses a bar used to paint the weekday names and every
         day number blue. `select-none` here rather than only while a drag is running, which is what
         it used to be, because the selection begins on the gesture that starts the drag. -->
    <div
        class="flex min-h-0 flex-1 flex-col select-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none]"
    >
        <div class="grid grid-cols-7">
            <div
                v-for="name in weekdayNames"
                :key="name"
                class="px-2 py-1.5 text-center text-[0.75rem] font-medium text-muted-foreground"
            >
                {{ name }}
            </div>
        </div>
        <!-- Six rows share the pane's height and scroll only when it is too short for them; the
             `ScrollArea` is what scrolls and `scroll-area-fill` is what lets the grid keep filling it
             when it is not. -->
        <ScrollArea class="scroll-area-fill flex min-h-0 flex-1 flex-col">
            <div
                ref="grid"
                class="grid min-h-0 flex-1 grid-rows-[repeat(6,minmax(4.5rem,1fr))]"
                :data-dragging="drag ? '' : undefined"
                @wheel="onWheel"
            >
                <!--
                    A week is two layers: the day cells, which own the borders, the day number and
                    every pointer gesture, and the lanes above them, which own the bars. They have to
                    be separate — a bar spans columns, so it cannot live inside one of the cells it
                    crosses.

                    `month-week` stays a class rather than becoming a utility because it is a handle:
                    a `ResizeObserver` finds the first one to work out how many lanes fit. Its two
                    custom properties are the other half of that measurement and are in `style.css`
                    with the JavaScript constants they have to agree with.

                    `minmax(0, 1fr)` on both layers, which is what `grid-cols-7` compiles to, and
                    never a bare `1fr`: that means `minmax(auto, 1fr)`, so a column refuses to shrink
                    below the widest thing in it. The cells hold a number and never notice; the lanes
                    hold titles, and one long one steals the width from the rest and slides every bar
                    out of the day it belongs to. The two layers are drawn on top of each other and
                    have to agree about where Thursday is.
                -->
                <div v-for="(week, weekIndex) in weeks" :key="weekIndex" class="month-week relative min-h-0">
                    <div class="grid h-full min-h-0 grid-cols-7" @pointermove="trackDrag">
                        <div
                            v-for="day in week"
                            :key="day.toISOString()"
                            class="group flex min-w-0 flex-col gap-1 border-t border-l border-border p-1 first:border-l-0 data-[editable]:cursor-cell data-[other-month]:bg-[color-mix(in_oklch,var(--muted)_45%,transparent)] data-[today]:bg-[color-mix(in_oklch,var(--primary)_6%,transparent)]"
                            :data-other-month="isOtherMonth(day) ? '' : undefined"
                            :data-today="sameDay(day, today) ? '' : undefined"
                            :data-editable="canEdit ? '' : undefined"
                            :data-day="day.getTime()"
                            @pointerdown="beginDrag(day, $event)"
                            @pointerenter="extendDrag(day)"
                            @contextmenu.prevent.stop="openDayMenu(day, $event)"
                        >
                            <div class="flex items-center justify-between">
                                <!-- Today's number in the same filled disc the week view uses: one
                                     mark across the plugin rather than an emphasis per view. -->
                                <button
                                    class="cursor-pointer rounded-full border-0 bg-transparent px-1.5 py-[0.0625rem] font-[inherit] text-[0.75rem] text-muted-foreground hover:bg-accent hover:text-accent-foreground group-data-[today]:bg-primary group-data-[today]:font-semibold group-data-[today]:text-primary-foreground"
                                    type="button"
                                    @pointerdown.stop
                                    @click.stop="emit('day', day)"
                                >
                                    {{ dayNumber.format(day.getDate()) }}
                                </button>
                                <!-- A `+` typed into a hand-styled button was the one control in this
                                     grid that is a *button* rather than a piece of the calendar, and it
                                     had none of the skin one wears. `ghost` at `icon-xs`, which is the
                                     size the shell uses for an action that lives inside a row. -->
                                <Button
                                    v-if="canEdit"
                                    variant="ghost"
                                    size="icon-xs"
                                    type="button"
                                    class="invisible text-muted-foreground group-hover:visible focus-visible:visible"
                                    :aria-label="`New event on ${day.toDateString()}`"
                                    data-tip="New event"
                                    @pointerdown.stop
                                    @click.stop="addOn(day, $event)"
                                >
                                    <Plus />
                                </Button>
                            </div>
                        </div>
                    </div>

                    <!--
                        The bars, in their own layer above the cells: a run belongs to the week rather
                        than to any one of the days under it, and only a layer that spans the row can
                        be given a column span at all.

                        The layer is only a frame for the bars, so it takes no pointers and the cells
                        underneath go on receiving the drags — and while a span is being drawn, even
                        the bars step out of the way.
                    -->
                    <div
                        class="pointer-events-none absolute inset-x-0 top-[var(--calendar-head)] bottom-0 grid auto-rows-[var(--calendar-lane)] grid-cols-7 [&>*]:pointer-events-auto"
                        :class="drag && '[&>*]:pointer-events-none'"
                    >
                        <button
                            v-for="segment in visible(layouts[weekIndex])"
                            :key="segment.entry.key"
                            :data-entry="segment.entry.id"
                            class="group/chip"
                            :class="
                                chipClass({
                                    lane: true,
                                    filled: segment.entry.fields.allDay || segment.endIndex > segment.startIndex,
                                    pending: !segment.entry.source,
                                    cancelled: isCancelled(segment.entry.fields),
                                    continuesBefore: segment.continuesBefore,
                                    continuesAfter: segment.continuesAfter,
                                    selected: Boolean(segment.entry.source) && segment.entry.id === props.selected
                                })
                            "
                            :data-selected="
                                segment.entry.source && segment.entry.id === props.selected ? '' : undefined
                            "
                            type="button"
                            :data-pending="segment.entry.source ? undefined : ''"
                            :data-cancelled="isCancelled(segment.entry.fields) ? '' : undefined"
                            :disabled="!segment.entry.source"
                            :style="{
                                gridColumn: `${segment.startIndex + 1} / span ${segment.endIndex - segment.startIndex + 1}`,
                                gridRow: laneOf(layouts[weekIndex], segment) + 1
                            }"
                            :title="segmentLabel(segment.entry)"
                            @pointerdown.stop
                            @click.stop="openBar(segment.entry, $event)"
                            @contextmenu.prevent.stop="openBarMenu(segment.entry, $event)"
                        >
                            <span
                                v-if="segmentTime(segment.entry)"
                                :class="
                                    chipTimeClass(segment.entry.fields.allDay || segment.endIndex > segment.startIndex)
                                "
                            >
                                {{ segmentTime(segment.entry) }}
                            </span>
                            <span :class="CHIP_TITLE">{{ segment.entry.title }}</span>
                        </button>

                        <button
                            v-for="(day, dayIndex) in week"
                            v-show="hiddenOn(layouts[weekIndex], dayIndex) > 0"
                            :key="`more-${day.toISOString()}`"
                            class="min-w-0 cursor-pointer self-center overflow-hidden border-0 bg-transparent px-1.5 text-left font-[inherit] text-[0.6875rem] whitespace-nowrap text-muted-foreground hover:text-foreground hover:underline"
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
        </ScrollArea>
    </div>
</template>
