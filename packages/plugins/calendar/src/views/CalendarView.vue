<script setup lang="ts">
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Ellipsis, ExternalLink, Plus } from "@lucide/vue";
import { useReserved } from "@note/ui/lib/reserve";
import { Button } from "@note/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@note/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@note/ui/tabs";
import CalendarMenu from "../components/CalendarMenu.vue";
import EventCard from "../components/EventCard.vue";
import EventMount from "../components/EventMount.vue";
import QuickCreate from "../components/QuickCreate.vue";
import { CANCELLED_TITLE } from "../lib/chip";
import { entryKey, loadEntries, type CalendarEntries, type CalendarEntry, type Window } from "../lib/events";
import {
    anchorOf,
    type Anchor,
    type CalendarMode,
    type Draft,
    type MenuRequest,
    type Pending
} from "../lib/interaction";
import { weekStartsOn as weekStartFor } from "@note/ui/date-time";
import MonthGrid from "../components/MonthGrid.vue";
import PeriodPicker from "../components/PeriodPicker.vue";
import TimeGrid from "../components/TimeGrid.vue";
import {
    addDays,
    addMonths,
    allDayRange,
    endsAt,
    eventConfig,
    formatDay,
    formatWhen,
    isCancelled,
    monthGrid,
    startOfDay,
    startsAt,
    timedRange,
    weekDays,
    type EventFields
} from "../lib/model";
import { sendOutcome, sendPending } from "../lib/invitations";
import { actOnEvent, fileInto, type EntryActionScope } from "../lib/entry-actions";
import { entryMenuItems } from "../lib/entry-menu";
import { useSweep, useSwipe } from "../lib/grid-motion";
import { useIcsImport } from "../lib/ics-import-view";
import type { ContainerContext } from "@note/plugin-api";
import { registerCalendar } from "../lib/reveal";
import { revealTrace } from "../lib/debug";
import { flash, revealIn } from "@note/ui/lib/reveal";
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";

/**
 * A calendar: month, week and day over the entries that are its children.
 *
 * **Which view you were on belongs to the view, not to the container** (ADR 0008): two people, or
 * two panes, looking at the same calendar are not obliged to look at the same week, and a pane
 * rebuilt by a split must come back where it was. So the mode and the anchor date live in
 * `ctx.view`, which survives exactly that and nothing more.
 *
 * **Embedded, it is an agenda.** A month grid in a paragraph of a document is unreadable at the size
 * a document gives it, and the useful thing to put in a page is what is coming up — so `embed` mode
 * draws the next entries as a list. The container contract asks for three modes, not for the same
 * picture three times.
 */
const props = defineProps<{ ctx: ContainerContext }>();

type Mode = CalendarMode;

const mode = props.ctx.view.ref<Mode>("mode", "month");
const anchorDay = props.ctx.view.ref<string>("anchor", formatDay(new Date()));

const entries = ref<CalendarEntry[]>([]);
const truncated = ref(false);
const status = ref<"loading" | "ready" | "failed">("loading");

const locale = props.ctx.platform.locale;
const weekStartsOn = weekStartFor(locale);
const canEdit = computed(() => props.ctx.permission.value !== "view");
const isEmbed = props.ctx.mode === "embed";

const anchor = computed(() => {
    const [year, month, day] = anchorDay.value.split("-").map(Number);
    return new Date(year, (month || 1) - 1, day || 1, 0, 0, 0, 0);
});

/**
 * "Now", re-read once a minute. It draws the line across today's column and decides which cell is
 * highlighted — both of which are wrong for as long as nothing re-reads them, and a calendar left
 * open overnight is the normal case rather than the exotic one.
 */
const now = ref(new Date());
const clock = setInterval(() => (now.value = new Date()), 60_000);
onBeforeUnmount(() => clearInterval(clock));

/**
 * Showing the entry somebody was sent to (ADR 0059, ADR 0028).
 *
 * The day has already moved by the time this runs — `reveal` writes the anchor, and the grid redraws
 * from it — so this is the "which one", and then the answer: a week has thirty chips on it, and
 * arriving at the right week with nothing marked is arriving at a wall of appointments.
 *
 * **It ends in the card**, which is what makes a search result and a click on a chip the same
 * gesture. Somebody who searched for a meeting wanted the meeting, not the Tuesday it is on, and the
 * card is this view's answer to "what is this" everywhere else — so a hit in the palette, a hit in
 * `Ctrl+F`, and an entry clicked in an embedded agenda all land on the week with the thing they asked
 * for open on top of it.
 *
 * Two ticks, not one. The first lets the anchor's watcher redraw the grid; the chip does not exist in
 * the DOM until it has. `data-entry` is on every chip in every scale for exactly this lookup.
 */
onBeforeUnmount(() => revealTrace(props.ctx, "calendar view unmounting", { calendar: props.ctx.containerId }));

onBeforeUnmount(
    registerCalendar(props.ctx, {
        show(containerId) {
            const began = performance.now();
            revealTrace(props.ctx, "show called", { containerId, anchor: anchorDay.value, mode: mode.value });
            void (async () => {
                /**
                 * **Every** chip for this entry, not the first one.
                 *
                 * One appointment is often several chips: a run that crosses a week boundary is drawn
                 * as one bar per week in the month, cut flat at each end to say it continues, and in
                 * the week view an all-day range is a chip per day. They are separate elements with
                 * the same `data-entry`, so a `querySelector` marked the first Sunday-to-Saturday
                 * piece and left the rest of a five-day meeting unlit — the reader is looking at four
                 * bars and one of them is the answer for reasons nobody can see.
                 */
                const chipsFor = (): HTMLElement[] => [
                    ...(surface.value?.querySelectorAll<HTMLElement>(`[data-entry="${containerId}"]`) ?? [])
                ];
                /**
                 * **Waited for, not sampled once.**
                 *
                 * Two ticks were enough when the reveal arrived at a calendar that was already on
                 * screen: the anchor moves, the watcher redraws the grid, and the chip is there. They
                 * are not enough for the case capture exists for — a calendar with **no tab open**,
                 * asked to show an entry the moment it mounts, which has not read its entries yet.
                 * Sampling once there found nothing and gave up silently, so a search hit landed on
                 * the right month with nothing marked and no card: everything worked except the part
                 * anybody would notice.
                 *
                 * A poll rather than a watcher on `entries`, because what is being waited for is the
                 * *rendered* chip and there are two asynchronies between the fetch and it. The bound
                 * is generous — a fresh tab loads a plugin bundle first — and expiring is not an
                 * error: the entry may simply be outside the window this scale draws.
                 *
                 * A tick before the first look, and a frame between tries: a calendar that is already
                 * showing the day answers on the first pass, and that case must not be charged for
                 * the one that is not.
                 */
                const deadline = Date.now() + 4000;
                await nextTick();
                let chips = chipsFor();
                while (chips.length === 0 && Date.now() < deadline) {
                    await new Promise((settle) => setTimeout(settle, 32));
                    await nextTick();
                    chips = chipsFor();
                }
                // The first, for the scroll: bringing the *start* of a run into view is the answer to
                // "where is it", and centring its last day would open the week after the meeting.
                const chip = chips[0];
                revealTrace(props.ctx, chip ? "chips found" : "no chip before the deadline; no card", {
                    containerId,
                    chips: chips.length,
                    waitedMs: Math.round(performance.now() - began),
                    entries: entries.value.length,
                    status: status.value,
                    anchor: anchorDay.value
                });
                if (!chip) {
                    return;
                }
                /**
                 * The mark first, and through `flash`, which is what makes it re-triggerable.
                 *
                 * Setting the attribute by hand was not enough on its own: an attribute that is
                 * already there does not start a CSS animation again, so clicking the same entry
                 * twice marked it once. The old timer was not cancelled either, so the second mark
                 * inherited what was left of the first one's two seconds and vanished early.
                 * `flash` rewinds the animation and replaces the timer — see `@note/ui/lib/reveal`.
                 *
                 * Removed after the animation rather than left on: it is "you were sent here", not a
                 * state, and a ring that stays makes the next reveal ambiguous.
                 */
                for (const piece of chips) {
                    flash(piece, { ms: 2000 });
                }
                const viewport = chip.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
                if (viewport) {
                    /**
                     * Only this grid's scroller. `scrollIntoView` walked every scroller between the
                     * chip and the document, through shadow roots and out into the shell's own panes,
                     * so landing on an appointment moved the page under the tab strip.
                     *
                     * **And briefly.** `revealIn`'s defaults keep correcting for a second and a half
                     * before they will call it an arrival, which is right for a transcript whose
                     * embeds mount one after another and pointless here: a grid is one render, and
                     * nothing in it grows afterwards. The card waits on this, so those defaults were
                     * the whole of why an appointment opened from a search took two seconds to show
                     * anything — the calendar was on the right day almost at once, and then sat there.
                     */
                    await revealIn(viewport, () => chipsFor()[0], { atLeast: 0, quiet: 100 });
                }
                /**
                 * The card last, and only once the scrolling has finished: it is anchored to the box
                 * the chip occupies *now* (`entryBox`), measured when it opens, and a card opened
                 * before the reveal had settled hung two hundred pixels from the appointment it was
                 * about.
                 *
                 * Re-read rather than reused for the same reason — the element survives the scroll,
                 * its rectangle does not — and skipped where there is nothing to be beside: an
                 * embedded agenda draws no grid, and a card in a paragraph of somebody's document is
                 * not what a search result should do to the page they were reading.
                 */
                revealTrace(props.ctx, "scrolled; opening the card", {
                    containerId,
                    chipStillThere: Boolean(chipsFor()[0]),
                    isEmbed,
                    elapsedMs: Math.round(performance.now() - began)
                });
                if (!isEmbed && chipsFor()[0]) {
                    const box = chipsFor()[0]!.getBoundingClientRect();
                    openEntry(containerId, { x: box.left, y: box.bottom });
                }
            })();
        }
    })
);

const days = computed(() => (mode.value === "day" ? [anchor.value] : weekDays(anchor.value, weekStartsOn)));

const heading = computed(() => {
    if (mode.value === "month") {
        return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(anchor.value);
    }
    if (mode.value === "day") {
        return new Intl.DateTimeFormat(locale, {
            weekday: "long",
            day: "numeric",
            month: "long",
            year: "numeric"
        }).format(anchor.value);
    }
    const week = days.value;
    const first = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(week[0]);
    const last = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }).format(
        week[week.length - 1]
    );
    return `${first} – ${last}`;
});

/** The heading for the phone's bar, which has the width of one short line between two arrows. */
const shortHeading = computed(() => {
    if (mode.value === "month") {
        return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(anchor.value);
    }
    if (mode.value === "day") {
        return new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(
            anchor.value
        );
    }
    const week = days.value;
    const format = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
    return `${format.format(week[0])} – ${format.format(week[week.length - 1])}`;
});

/** The next fifteen entries from the start of today — what `embed` mode shows. */
const agenda = computed(() => {
    const from = startOfDay(now.value).getTime();
    return entries.value.filter((entry) => endsAt(entry.fields).getTime() >= from).slice(0, 15);
});

// --- loading -------------------------------------------------------------------------------------

/**
 * What is on screen, which is also all that is read.
 *
 * Entries live under `year / month` (see `periods.ts`), so a view that knows its own dates can ask
 * for three folders instead of a calendar's whole history. Embedded, the question is not "this
 * month" but "what is coming up", so the window is today and the quarter after it.
 */
const visible = computed<Window>(() => {
    if (isEmbed) {
        const from = startOfDay(now.value);
        return { from, to: new Date(from.getFullYear(), from.getMonth() + 3, 1) };
    }
    if (mode.value === "month") {
        const weeks = monthGrid(anchor.value, weekStartsOn);
        return { from: weeks[0][0], to: weeks[weeks.length - 1][6] };
    }
    return { from: days.value[0], to: days.value[days.value.length - 1] };
});

/**
 * Which *months* are on screen. Reloading is keyed to this rather than to the window itself: paging
 * a week inside one month needs no new entries, and refetching on every step would put a request
 * behind every arrow press.
 */
const windowKey = computed(() => {
    const { from, to } = visible.value;
    return `${from.getFullYear()}-${from.getMonth()}:${to.getFullYear()}-${to.getMonth()}`;
});

let generation = 0;
/** The period folders the last load went through: a change under one is a change to this calendar. */
let folders = new Set<string>();

async function load(): Promise<void> {
    const mine = ++generation;
    try {
        const result: CalendarEntries = await loadEntries(props.ctx.containers, props.ctx.containerId, visible.value);
        if (mine !== generation) {
            return;
        }
        entries.value = result.entries;
        folders = new Set(result.folders);
        truncated.value = result.truncated;
        status.value = "ready";
    } catch (error) {
        if (mine === generation) {
            status.value = "failed";
        }
        props.ctx.log.warn("could not read the calendar's entries", { error: String(error) });
    }
}

void load();

/**
 * Entries arrive from elsewhere — the mail reader adding an invitation, the agent, another browser —
 * so a calendar left open has to notice. Coalesced, for the same reason the directory plugin
 * coalesces: one drag or one mirror pass produces a burst of these.
 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
const unsubscribe = props.ctx.containers.onChanged((event) => {
    // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
    if (event.change === "content") {
        return;
    }
    const mine = event.parentId === props.ctx.containerId || event.containerId === props.ctx.containerId;
    const known = entries.value.some((entry) => entry.container.id === event.containerId);
    /*
     * Or filed under something this calendar holds (2026-12-14). Entries live in year and month
     * folders, and a changed occurrence under its series, so an invitation the mail reader filed or
     * an event made in another browser names a month as its parent — and was never drawn here until
     * the calendar was opened again.
     */
    const under =
        event.parentId !== null &&
        (folders.has(event.parentId) || entries.value.some((entry) => entry.container.id === event.parentId));
    if (mine || known || under) {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => void load(), 60);
    }
});

props.ctx.onDispose(() => {
    unsubscribe();
    clearTimeout(reloadTimer);
});

watch(
    () => props.ctx.containerId,
    () => void load()
);

// Moving to a month that has not been read yet is the other reason to load. The entries already on
// screen stay there until the new ones arrive, so paging does not blink through an empty grid.
watch(windowKey, () => void load());

// --- moving about --------------------------------------------------------------------------------

/**
 * The grid moving, as a nudge rather than as a journey.
 *
 * It is animated **imperatively, on the surface**, rather than by keying the grids and letting a
 * `<Transition>` cross-fade them. Keying rebuilds the component on every step, and `TimeGrid` opens
 * itself at the working hour when it mounts — so paging a week would throw away wherever the reader
 * had scrolled to, every time. The wrapper survives, so nothing inside it has to be rebuilt to make
 * it move.
 *
 * **A burst does not animate.** Holding the arrow down, or a continuous trackpad scroll, arrives as
 * steps a couple of hundred milliseconds apart; sliding each one turns a fast scan through the year
 * into a queue of little animations lagging behind the pointer. So a step that follows hard on the
 * last one cancels what is running and simply lands, which is what Google Calendar does and is the
 * behaviour people are already used to.
 */
const surface = ref<HTMLElement>();

// --- the bar on a narrow pane ---------------------------------------------------------------------

/**
 * Below this width the bar is one line — the arrows either side of a heading that opens the go-to
 * card, which on a phone also holds the view switch — and "New event" is a round button in the corner.
 * Above it the switch is a segmented control in the bar, beside Today and the heading.
 *
 * Measured on the view rather than read from the window, because a narrow desktop pane is the same
 * problem as a phone and the answer should be the same.
 */
const COMPACT_BELOW = 640;
const root = ref<HTMLElement>();
const rootWidth = ref(Number.POSITIVE_INFINITY);
const compact = computed(() => !isEmbed && rootWidth.value < COMPACT_BELOW);
const measure = new ResizeObserver((entries) => {
    rootWidth.value = entries[0]?.contentRect.width ?? rootWidth.value;
});
watch(root, (element, previous) => {
    if (previous) {
        measure.unobserve(previous);
    }
    if (element) {
        measure.observe(element);
    }
});
onBeforeUnmount(() => measure.disconnect());

/**
 * The corner button, reserved (`ui.reserve`) because the shell floats the agent's button in the same
 * corner of a desktop pane; on the phone there is nothing there and the reservation costs nothing.
 */
useReserved(useTemplateRef<HTMLElement>("fab"), (element) => props.ctx.ui.reserve(element));

/**
 * A sideways swipe over the grid pages it, the way every phone calendar does. Only a swipe that is
 * plainly sideways — twice as far across as down — so scrolling the hours never pages by accident; and
 * only on the narrow bar, where the arrows are small and far from the thumb.
 */
const { swipeStart, swipeEnd } = useSwipe(compact, step);
const sweep = useSweep(surface);

/** Moves the calendar and lets the surface follow, working the direction out from the dates. */
async function goTo(day: Date): Promise<void> {
    // A card is anchored to a chip; paging the calendar takes that chip away, and a card left behind
    // points at whatever now occupies the rectangle it measured.
    closeCard("the calendar was paged");
    const direction = day.getTime() === anchor.value.getTime() ? 0 : day.getTime() > anchor.value.getTime() ? 1 : -1;
    anchorDay.value = formatDay(day);
    // After the render, so the nudge carries the days it is moving to rather than the ones it left.
    await nextTick();
    sweep(direction);
}

function step(direction: -1 | 1): void {
    if (mode.value === "month") {
        void goTo(addMonths(anchor.value, direction));
        return;
    }
    void goTo(addDays(anchor.value, direction * (mode.value === "week" ? 7 : 1)));
}

function goToday(): void {
    void goTo(new Date());
}

const VIEWS: { value: Mode; label: string }[] = [
    { value: "month", label: "Month" },
    { value: "week", label: "Week" },
    { value: "day", label: "Day" }
];

/** The view switch. The days do not change, so this fades rather than travels. */
async function setMode(next: Mode): Promise<void> {
    if (next === mode.value) {
        return;
    }
    mode.value = next;
    await nextTick();
    sweep(0);
}

/**
 * The heading is a control: it opens a year of months to jump to.
 *
 * Paging is fine for "last month" and hopeless for "next March", which is eight presses of an arrow
 * with a redraw between each — so the thing that names where you are is also the way to leave.
 */
const picker = ref<Anchor | null>(null);

function openPicker(event: MouseEvent): void {
    draft.value = null;
    menu.value = null;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // The phone's heading is centred in its bar, and the card is centred under it (`align` below).
    picker.value = { x: compact.value ? rect.left + rect.width / 2 : rect.left, y: rect.bottom + 4 };
}

/**
 * The picker lands on a day, not on a month — in week and day view a month is not somewhere the
 * calendar can go, and choosing which day is the whole point of opening it there.
 */
function goToDay(day: Date): void {
    picker.value = null;
    void goTo(day);
}

/** The view switch inside the go-to card (the phone's bar). Closes the card: the choice is made. */
function pickMode(next: Mode): void {
    picker.value = null;
    void setMode(next);
}

function pickToday(): void {
    picker.value = null;
    goToday();
}

function openDay(day: Date): void {
    mode.value = "day";
    void goTo(day);
}

// --- creating ------------------------------------------------------------------------------------

/**
 * The span the user has drawn and not yet agreed to.
 *
 * Nothing is written while this is open. A click on the grid is how you *read* a calendar, and a
 * grid that answered it by creating a container put "New event" into everybody else's copy of the
 * week as well as this one — so the gesture opens {@link QuickCreate} and Escape leaves no trace.
 */
const draft = ref<Draft | null>(null);

/**
 * The same event once Save has been pressed and before the calendar has read it back.
 *
 * Without this the bar the user was looking at blinks out on save and returns a moment later as the
 * real thing, which reads as "it did not work" for exactly as long as the round trip takes.
 */
const writing = ref<Pending | null>(null);

/** What the grids draw as not yet real. One at a time, by construction: saving closes the popup. */
const preview = computed<Pending | null>(() =>
    draft.value ? { fields: draft.value.fields, title: draft.value.title } : writing.value
);

/**
 * **A press on the grid while a popup is up closes the popup, and that is all it does.**
 *
 * The grids start a drag on pointer *down* and draw the span as the event about to be made, then
 * draft on pointer *up*; reka dismisses the popup on pointer down too. So one click away from a card
 * or an unsaved draft closed it and opened a fresh "New event" where the pointer landed (reported
 * 2026-09-21) — and dropping only the draft at pointer up still left the span drawn for as long as
 * the button was down, a flash of an appointment nobody asked for.
 *
 * So the press never reaches the grid. Taken in the window's capture phase, before anything below has
 * seen it: the popups are closed here, as reka would have closed them, and the event is stopped.
 * Only the pointer *down*: the click that follows still lands, so a click on another event still
 * opens that one, and the month's "+" still adds on its day.
 */
function notePress(event: PointerEvent): void {
    const popupUp = draft.value !== null || card.value !== null || menu.value !== null || picker.value !== null;
    if (!popupUp || !surface.value || !event.composedPath().includes(surface.value)) {
        return;
    }
    event.stopPropagation();
    draft.value = null;
    closeCard("a press on the grid");
    menu.value = null;
    picker.value = null;
}

window.addEventListener("pointerdown", notePress, true);
onBeforeUnmount(() => window.removeEventListener("pointerdown", notePress, true));

function openDraft(request: Draft): void {
    if (!canEdit.value) {
        return;
    }
    closeCard("a draft was opened");
    menu.value = null;
    draft.value = request;
}

// --- reading one entry ---------------------------------------------------------------------------

/**
 * The entry a click opened, as a card beside it.
 *
 * **A click on an event is a question about the week it is in.** Answering it by putting the event's
 * page in a tab takes the week away — the days either side, the tab that was there, wherever the
 * reader had scrolled to — which is a great deal to spend on "what is this, and who is coming".
 * `EventCard` holds the event's own view open over the grid instead, and its one button is the tab,
 * for when the answer is not enough.
 *
 * Anchored twice over: the id finds what the grid drew (`entryBox`), and the pointer is the fallback
 * for an entry the view is not showing — a chip in a week that has since been paged away.
 */
const card = ref<{ containerId: string; at: Anchor } | null>(null);

/** Every way the card goes away, through one door, so the trace can say which (`lib/debug.ts`). */
function closeCard(reason: string): void {
    if (card.value) {
        revealTrace(props.ctx, "card closed", { containerId: card.value.containerId, reason });
    }
    card.value = null;
}

function openEntry(containerId: string, at: Anchor): void {
    revealTrace(props.ctx, "openEntry", { containerId, isEmbed, replacing: card.value?.containerId ?? null });
    draft.value = null;
    menu.value = null;
    /**
     * **Embedded, the click is a way out rather than a card** (ADR 0028).
     *
     * An agenda in the margin of a document is a reminder of what is coming, and a popover the width
     * of the event's whole form opened over the paragraph somebody is reading is the opposite of
     * that: it covers the page to answer a question that was asked *about the page*. What the reader
     * wants from there is the calendar.
     *
     * So it opens the entry the ordinary way — **not** `exact` — and this calendar captures it,
     * exactly as it captures a hit from the palette: the shell opens the calendar in a tab, hands it
     * the entry, and `show` above goes to the day and opens the card there. One route, one landing.
     */
    if (isEmbed) {
        props.ctx.ui.open(containerId);
        return;
    }
    /**
     * **Where the card does not fit, the event covers the calendar**, in this tab, with a way back —
     * the way the mail reader and the library read one thing on a narrow pane.
     *
     * The card is 26rem wide, and a pane that cannot hold it beside the chip — a phone, or a calendar
     * squeezed into a side column — got a popup covering the whole grid with its edges cut off. It then
     * opened a tab per event instead, which on a phone was a tab list filling up with appointments and
     * no way back to the week but to find its tab.
     */
    if ((surface.value?.clientWidth ?? Infinity) < CARD_ROOM) {
        closeCard("the event is read over the calendar instead");
        reading.value = containerId;
        return;
    }
    card.value = { containerId, at };
}

/**
 * The event read over the calendar on a narrow pane (see `openEntry`). Covering rather than replacing,
 * so the grid underneath keeps its day and its scroll for when back uncovers it.
 */
const reading = ref<string>();

function closeReading(): void {
    reading.value = undefined;
}

/** Back — the reader's arrow, `Alt+←` or the mouse's (`ui.backStep`) — for as long as it covers. */
let withdrawBack: (() => void) | undefined;
watch(
    reading,
    (id) => {
        withdrawBack?.();
        withdrawBack = id ? props.ctx.ui.backStep?.("the calendar", closeReading) : undefined;
    },
    { immediate: true }
);
onBeforeUnmount(() => withdrawBack?.());

/** The narrowest pane the event card is drawn in: its own 26rem, and a margin either side of it. */
const CARD_ROOM = 480;

/** What the card is called, for anyone who cannot see it. The entries are already loaded here; the
 * card itself never asks the platform for a title it would then draw twice. */
function titleOf(containerId: string): string {
    return entries.value.find((entry) => entry.container.id === containerId)?.title ?? "Event";
}

/** The tab, from the card. `exact` because the calendar is the application this was clicked in
 * (ADR 0028): without it the event resolves back to this calendar, which is the view that asked. */
function openInTab(containerId: string): void {
    closeCard("opened in a tab");
    props.ctx.ui.open(containerId, { exact: true, permanent: true });
}

/** The popup edits its own copy of the fields; this is how the bar behind it hears about that. */
function reviseDraft(input: { title: string; fields: EventFields }): void {
    if (draft.value) {
        draft.value = { ...draft.value, title: input.title, fields: input.fields };
    }
}

/** The bar's button, anchored under itself rather than at a pointer that was never on the grid. */
function draftFromBar(event: MouseEvent): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const start = startOfDay(anchor.value);
    start.setHours(9);
    openDraft({
        title: "",
        fields: timedRange(start, new Date(start.getTime() + 3_600_000)),
        // Under the bar's button; over the corner one, which has nothing under it but the edge.
        at: compact.value ? { x: rect.left, y: rect.top - 4 } : { x: rect.left, y: rect.bottom + 4 }
    });
}

/** What the context menu's actions need from this view (`entry-actions.ts`). */
const actions: EntryActionScope = {
    get ctx() {
        return props.ctx;
    },
    entries,
    canEdit,
    locale,
    load
};

/**
 * Writes the draft: Save is the only thing in the popup that creates anything — **and, when there are
 * guests on it, the thing that invites them.**
 *
 * ADR 0029's rule is "notice on change, send on a click", and the reason it could not be "send on
 * change" is that the event *editor* has no save button: it writes on a 400 ms debounce, so a send
 * driven by the write would post half a typed title to everybody. This popup is the other case. It
 * has an explicit Save, the button says what it is about to do before it is pressed, and a person who
 * filled in a guest list has already asked for those people to be invited. Making them open the event
 * afterwards and find a second button was a step with nothing in it (reported 2026-08-28).
 *
 * Sending is **after** the create and never instead of it: the appointment is the thing that must
 * survive, an invitation carries the new container's id as its `UID`, and a chat server that is down
 * must not cost anybody the entry they just made. So a failure here is a toast over an event that
 * exists, with the rows saying who was missed — and the event's own send button retries exactly those.
 */
async function create(input: { title: string; fields: EventFields }): Promise<void> {
    draft.value = null;
    writing.value = { title: input.title, fields: input.fields };
    try {
        const created = await props.ctx.containers.create({
            type: "calendar-event",
            parentId: await fileInto(actions, input.fields),
            title: input.title,
            config: eventConfig(input.fields)
        });
        await invite(created.id, input);
        await load();
    } catch (error) {
        props.ctx.ui.toast("Could not create the event", { kind: "error", description: String(error) });
    } finally {
        // Handed over to the real entry, or given up on: either way it stops being drawn here.
        writing.value = null;
    }
}

/**
 * The invitations for an event this view has just written.
 *
 * `containerId` is passed explicitly because this context is the **calendar** and not the event: an
 * invitation sent under the calendar's id would be a message about a meeting no other client has ever
 * heard of, and the reply would have nothing here to land on (see `invitationFor`).
 *
 * Its own try/catch, so that nothing this does can undo the create above it.
 */
async function invite(containerId: string, input: { title: string; fields: EventFields }): Promise<void> {
    if (input.fields.invitees.length === 0) {
        return;
    }
    try {
        const outcome = await sendPending({
            ctx: props.ctx,
            title: input.title,
            fields: input.fields,
            containerId,
            // Written onto the event as each person is reached, exactly as the event screen does it —
            // so a send that dies halfway leaves a list saying who got one.
            persist: async (next) => {
                await props.ctx.containers.update(containerId, { config: eventConfig(next) });
            }
        });
        const said = sendOutcome(outcome.sent, outcome.failed);
        props.ctx.ui.toast(said.message, {
            kind: said.kind,
            ...(outcome.failed > 0 ? { description: "Open the event to see which, and to try again." } : {})
        });
    } catch (error) {
        props.ctx.ui.toast("The event was created, but the invitations did not go", {
            kind: "error",
            description: String(error)
        });
    }
}

// --- the context menu ----------------------------------------------------------------------------

const menu = ref<MenuRequest | null>(null);

function openMenu(request: MenuRequest): void {
    closeCard("the context menu was opened");
    draft.value = null;
    menu.value = request;
}

/** What may be done to what was right-clicked (`entry-menu.ts`). */
const menuItems = computed(() => entryMenuItems(menu.value, canEdit));

/**
 * Closes first, then acts. A `confirm` raised while the menu was still up would be drawn behind it,
 * and an action that re-read `menu.value` afterwards would find the null this just wrote.
 */
function runMenu(id: string): void {
    const request = menu.value;
    menu.value = null;
    if (request) {
        void act(id, request);
    }
}

async function act(id: string, request: MenuRequest): Promise<void> {
    const target = request.target;
    try {
        if (target.kind === "event") {
            await actOnEvent(actions, id, target.entry);
            return;
        }

        if (id === "open-day") {
            openDay(target.at);
        } else if (id === "new-all-day") {
            openDraft({ title: "", fields: allDayRange(target.at, target.at), at: request.at });
        } else if (id === "new") {
            // A slot on the all-day band has no hour of its own; the morning is what it means.
            const start = new Date(target.at);
            if (target.allDay) {
                start.setHours(9, 0, 0, 0);
            }
            openDraft({
                title: "",
                fields: timedRange(start, new Date(start.getTime() + 3_600_000)),
                at: request.at
            });
        }
    } catch (error) {
        props.ctx.ui.toast("That did not work", { kind: "error", description: String(error) });
    }
}

/** An agenda row has the same menu as anything else that draws an event. */
function openEntryMenu(entry: CalendarEntry, event: MouseEvent): void {
    openMenu({ target: { kind: "event", entry }, at: anchorOf(event) });
}

/**
 * When it is — and, for a meeting that was called off, that it is not happening.
 *
 * The agenda is the one calendar view with room for the word, so it says it: an embedded list is
 * read at a glance from the middle of a page, where a strike through a title is a font before it is a
 * fact. `EventEmbed` and the search row say it the same way, in the same place.
 */
function whenLabel(entry: CalendarEntry): string {
    const written = formatWhen(entry.fields, locale);
    return isCancelled(entry.fields) ? `Cancelled · ${written}` : written;
}

const { importing, importInput, importFile, droppingFiles, onFileDragOver, onFileDragLeave, onFileDrop } = useIcsImport(
    {
        get ctx() {
            return props.ctx;
        },
        locale,
        isEmbed,
        canEdit,
        load
    }
);

function agendaDay(entry: CalendarEntry): string {
    return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(startsAt(entry.fields));
}
</script>

<template>
    <div
        ref="root"
        class="relative flex flex-col bg-background text-foreground"
        :class="isEmbed ? 'h-auto' : 'h-full min-h-0'"
        :data-note-dropping="droppingFiles || undefined"
        @dragover="onFileDragOver"
        @dragleave="onFileDragLeave"
        @drop="onFileDrop"
    >
        <!--
            The bar. Two shapes of the same controls (`compact`): on a wide pane Today, the heading, the
            view as one segmented control, the rarely-used Import behind "⋯", and New event last; on a
            narrow one a single line of arrows around the heading — which opens the go-to card with
            the view switch in it — and New event as the corner button below.
        -->
        <header v-if="!isEmbed && !compact" class="flex items-center gap-2 border-b border-border px-3 py-2">
            <div class="flex items-center gap-1">
                <!-- Square and the same height as `Today` between them: `icon-sm` is `size-8` and
                     `sm` is `h-8`, which is the pairing the rest of the product uses for an arrow
                     beside a word. -->
                <Button variant="outline" size="icon-sm" type="button" aria-label="Previous" @click="step(-1)">
                    <ChevronLeft />
                </Button>
                <Button variant="outline" size="sm" type="button" @click="goToday">Today</Button>
                <Button variant="outline" size="icon-sm" type="button" aria-label="Next" @click="step(1)">
                    <ChevronRight />
                </Button>
            </div>
            <h2 class="min-w-0 flex-1">
                <Button
                    variant="ghost"
                    size="sm"
                    class="max-w-full px-2 text-[0.9375rem] font-semibold"
                    type="button"
                    data-tip="Go to a day"
                    @click="openPicker"
                >
                    <span class="truncate">{{ heading }}</span>
                    <ChevronDown class="text-muted-foreground" />
                </Button>
            </h2>
            <!-- One control with three answers, rather than three buttons that each look pressable. -->
            <Tabs :model-value="mode" @update:model-value="setMode($event as Mode)">
                <TabsList>
                    <TabsTrigger
                        v-for="view in VIEWS"
                        :key="view.value"
                        :value="view.value"
                        :data-testid="`calendar-view-${view.value}`"
                    >
                        {{ view.label }}
                    </TabsTrigger>
                </TabsList>
            </Tabs>
            <DropdownMenu v-if="canEdit">
                <DropdownMenuTrigger as-child>
                    <Button variant="ghost" size="icon-sm" type="button" aria-label="More" data-testid="calendar-more">
                        <Ellipsis />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" class="w-48">
                    <DropdownMenuItem
                        :disabled="importing"
                        data-testid="calendar-import"
                        @select="importInput?.click()"
                    >
                        {{ importing ? "Importing…" : "Import .ics file…" }}
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <Button v-if="canEdit" size="sm" type="button" @click="draftFromBar">
                <Plus />
                New event
            </Button>
        </header>
        <header v-else-if="!isEmbed" class="flex items-center gap-1 border-b border-border px-2 py-1.5">
            <Button variant="ghost" size="icon" type="button" aria-label="Previous" @click="step(-1)">
                <ChevronLeft />
            </Button>
            <h2 class="flex min-w-0 flex-1 justify-center">
                <Button
                    variant="ghost"
                    class="max-w-full px-2 text-[0.9375rem] font-semibold"
                    type="button"
                    data-testid="calendar-heading"
                    @click="openPicker"
                >
                    <span class="truncate">{{ shortHeading }}</span>
                    <ChevronDown class="text-muted-foreground" />
                </Button>
            </h2>
            <Button variant="ghost" size="icon" type="button" aria-label="Next" @click="step(1)">
                <ChevronRight />
            </Button>
            <DropdownMenu>
                <DropdownMenuTrigger as-child>
                    <Button variant="ghost" size="icon" type="button" aria-label="More" data-testid="calendar-more">
                        <Ellipsis />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" class="w-48">
                    <DropdownMenuItem @select="goToday">Today</DropdownMenuItem>
                    <DropdownMenuItem
                        v-if="canEdit"
                        :disabled="importing"
                        data-testid="calendar-import"
                        @select="importInput?.click()"
                    >
                        {{ importing ? "Importing…" : "Import .ics file…" }}
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </header>
        <!-- Import an `.ics` file. The input is the browser's own file dialog, opened from the menu; it
             is never shown, and it lives outside both bars so either can open it. -->
        <input
            v-if="canEdit && !isEmbed"
            ref="importInput"
            type="file"
            accept=".ics,text/calendar"
            hidden
            data-testid="calendar-import-file"
            @change="importFile"
        />

        <p v-if="status === 'failed'" class="flex items-center gap-2 px-3 py-2 text-[0.8125rem] text-muted-foreground">
            The entries could not be read.
            <Button variant="outline" size="sm" type="button" @click="load()">Try again</Button>
        </p>
        <p v-else-if="truncated" class="flex items-center gap-2 px-3 py-2 text-[0.8125rem] text-muted-foreground">
            This calendar has more entries than one view reads; the most recent are shown.
        </p>

        <!-- The thing that moves when the calendar does. It survives every step; only what it holds changes. -->
        <!-- What moves when the calendar moves. A wrapper and nothing else — the grids inside keep their
             own scrolling, and the clip is here so the nudge cannot push a horizontal scrollbar onto
             the pane. An embed has no pane to clip against and is as tall as its agenda. -->
        <div
            ref="surface"
            @touchstart.passive="swipeStart"
            @touchend.passive="swipeEnd"
            class="calendar-surface flex min-h-0 flex-col"
            :class="isEmbed ? 'flex-none overflow-visible' : 'flex-1 overflow-hidden'"
        >
            <template v-if="isEmbed">
                <ul class="flex list-none flex-col p-1">
                    <!--
                        The classes here were `agenda-row`, `agenda-button` and `agenda-title` and
                        matched **nothing**: they were the last of the hand-written stylesheet, and
                        the rules went when it did. Three spans ran together on one line, with no
                        hover and nothing lined up, for as long as nobody looked at an embedded
                        calendar. Utilities cannot rot that way — this is why the plugin's sheet is
                        four rules.
                    -->
                    <li v-for="entry in agenda" :key="entryKey(entry)">
                        <button
                            class="flex w-full cursor-pointer items-baseline gap-2 rounded-[calc(var(--radius)-2px)] border-0 bg-transparent px-2 py-1 text-left font-[inherit] text-[0.8125rem] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                            type="button"
                            :data-entry="entry.container.id"
                            :data-cancelled="isCancelled(entry.fields) ? '' : undefined"
                            @click="openEntry(entry.container.id, anchorOf($event))"
                            @contextmenu.prevent.stop="openEntryMenu(entry, $event)"
                        >
                            <span class="flex-none tabular-nums text-muted-foreground">{{ agendaDay(entry) }}</span>
                            <span
                                class="min-w-0 grow truncate font-medium"
                                :class="isCancelled(entry.fields) ? CANCELLED_TITLE : ''"
                                >{{ entry.title }}</span
                            >
                            <!-- Gives way first, like the breadcrumb on a search row: the day is
                                 already spelled out on the left of this row, and a title cut to
                                 fifteen characters so that the date can be written twice is the
                                 wrong half to keep. -->
                            <span class="min-w-0 shrink-[9] truncate text-[0.75rem] text-muted-foreground">{{
                                whenLabel(entry)
                            }}</span>
                        </button>
                    </li>
                    <li
                        v-if="agenda.length === 0 && status === 'ready'"
                        class="p-2 text-[0.8125rem] text-muted-foreground"
                    >
                        Nothing coming up.
                    </li>
                </ul>
            </template>

            <MonthGrid
                v-else-if="mode === 'month'"
                :entries="entries"
                :pending="preview"
                :anchor="anchor"
                :today="now"
                :week-starts-on="weekStartsOn"
                :locale="locale"
                :can-edit="canEdit"
                :selected="card?.containerId ?? null"
                @open="openEntry"
                @draft="openDraft"
                @menu="openMenu"
                @day="openDay"
                @step="step"
            />
            <TimeGrid
                v-else
                :entries="entries"
                :pending="preview"
                :days="days"
                :today="now"
                :now="now"
                :locale="locale"
                :can-edit="canEdit"
                :selected="card?.containerId ?? null"
                @open="openEntry"
                @draft="openDraft"
                @menu="openMenu"
            />
        </div>

        <QuickCreate
            v-if="draft"
            :ctx="ctx"
            :fields="draft.fields"
            :at="draft.at"
            :surface="surface"
            :locale="locale"
            :week-starts-on="weekStartsOn"
            :today="now"
            @save="create"
            @change="reviseDraft"
            @cancel="draft = null"
        />
        <!-- The entry a click opened. Keyed by the container so clicking a second event replaces the
             card rather than re-anchoring the first one's contents. -->
        <EventCard
            v-if="card"
            :key="card.containerId"
            :ctx="ctx"
            :container-id="card.containerId"
            :at="card.at"
            :surface="surface"
            :label="titleOf(card.containerId)"
            @open="openInTab(card.containerId)"
            @close="(reason: string) => closeCard(`the card dismissed itself: ${reason}`)"
        >
            <EventMount
                :ctx="ctx"
                :container-id="card.containerId"
                @ready="(drawn: boolean) => !drawn && closeCard('the event could not be drawn in the card')"
            />
        </EventCard>
        <section
            v-if="reading"
            class="absolute inset-0 z-30 flex flex-col bg-background"
            aria-label="Selected event"
            data-testid="calendar-reader"
        >
            <header class="flex flex-none items-center gap-2 border-b border-border py-1.5 pr-2 pl-1">
                <Button
                    variant="ghost"
                    size="icon-sm"
                    class="flex-none text-muted-foreground"
                    type="button"
                    aria-label="Back to the calendar"
                    data-tip="Back to the calendar"
                    data-testid="calendar-reader-back"
                    @click="closeReading"
                >
                    <ArrowLeft />
                </Button>
                <span class="min-w-0 flex-1 truncate font-semibold">{{ titleOf(reading) }}</span>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    class="flex-none text-muted-foreground"
                    type="button"
                    aria-label="Open this event in a tab"
                    data-tip="Open in a tab"
                    @click="openInTab(reading)"
                >
                    <ExternalLink />
                </Button>
            </header>
            <div class="min-h-0 flex-1">
                <EventMount
                    :key="reading"
                    :ctx="ctx"
                    :container-id="reading"
                    @ready="(drawn: boolean) => !drawn && closeReading()"
                />
            </div>
        </section>
        <CalendarMenu v-if="menu" :items="menuItems" :at="menu.at" @pick="runMenu" @close="menu = null" />
        <PeriodPicker
            v-if="picker"
            :anchor="anchor"
            :today="now"
            :week-starts-on="weekStartsOn"
            :at="picker"
            :locale="locale"
            :mode="compact ? mode : undefined"
            :align="compact ? 'center' : 'start'"
            @pick="goToDay"
            @mode="pickMode"
            @today="pickToday"
            @cancel="picker = null"
        />
        <!-- New event on a narrow pane: where the thumb is, as mail's write button is. -->
        <div v-if="compact && canEdit" ref="fab" class="absolute right-4 bottom-4 z-20">
            <Button
                type="button"
                class="size-14 rounded-2xl shadow-lg [&_svg]:size-6"
                aria-label="New event"
                data-testid="calendar-new-fab"
                @click="draftFromBar"
            >
                <Plus />
            </Button>
        </div>
    </div>
</template>
