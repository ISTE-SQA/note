<script setup lang="ts">
import { loadEntries, type CalendarEntries, type CalendarEntry } from "./events";
import { weekStartsOn as weekStartFor } from "./locale";
import MonthGrid from "./MonthGrid.vue";
import TimeGrid from "./TimeGrid.vue";
import {
    addDays,
    addMonths,
    defaultFields,
    endsAt,
    eventConfig,
    formatDay,
    formatWhen,
    startOfDay,
    startsAt,
    weekDays
} from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { computed, onBeforeUnmount, ref, watch } from "vue";

/**
 * A calendar (`Note.md` §7.9): month, week and day over the entries that are its children.
 *
 * **Which view you were on belongs to the view, not to the container** (ADR 0013): two people, or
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

type Mode = "month" | "week" | "day";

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

/** The next fifteen entries from the start of today — what `embed` mode shows. */
const agenda = computed(() => {
    const from = startOfDay(now.value).getTime();
    return entries.value.filter((entry) => endsAt(entry.fields).getTime() >= from).slice(0, 15);
});

// --- loading -------------------------------------------------------------------------------------

let generation = 0;

async function load(): Promise<void> {
    const mine = ++generation;
    try {
        const result: CalendarEntries = await loadEntries(props.ctx.containers, props.ctx.containerId);
        if (mine !== generation) {
            return;
        }
        entries.value = result.entries;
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
    const mine = event.parentId === props.ctx.containerId || event.containerId === props.ctx.containerId;
    const known = entries.value.some((entry) => entry.container.id === event.containerId);
    if (mine || known) {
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

// --- moving about --------------------------------------------------------------------------------

function step(direction: -1 | 1): void {
    if (mode.value === "month") {
        anchorDay.value = formatDay(addMonths(anchor.value, direction));
        return;
    }
    anchorDay.value = formatDay(addDays(anchor.value, direction * (mode.value === "week" ? 7 : 1)));
}

function goToday(): void {
    anchorDay.value = formatDay(new Date());
}

function openDay(day: Date): void {
    anchorDay.value = formatDay(day);
    mode.value = "day";
}

// --- creating ------------------------------------------------------------------------------------

/**
 * A new entry, opened for editing straight away.
 *
 * It is created with a real title rather than an empty one because the title is the container's, and
 * an untitled row in the tree is indistinguishable from a broken one. `at` carries the hour a click
 * on the grid landed on; a click on a month cell means that day at the default hour.
 */
async function createEvent(at: Date, allDay = false): Promise<void> {
    if (!canEdit.value) {
        return;
    }
    const fields = allDay
        ? defaultFields(at, true)
        : (() => {
              const start = new Date(at);
              if (start.getHours() === 0 && start.getMinutes() === 0) {
                  start.setHours(9);
              }
              const end = new Date(start);
              end.setHours(end.getHours() + 1);
              return { ...defaultFields(start), start: start.toISOString(), end: end.toISOString() };
          })();

    try {
        const container = await props.ctx.containers.create({
            type: "calendar-event",
            parentId: props.ctx.containerId,
            title: "New event",
            config: eventConfig(fields)
        });
        await load();
        props.ctx.ui.open(container.id);
    } catch (error) {
        props.ctx.ui.toast("Could not create the event", { kind: "error", description: String(error) });
    }
}

function whenLabel(entry: CalendarEntry): string {
    return formatWhen(entry.fields, locale);
}

function agendaDay(entry: CalendarEntry): string {
    return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(startsAt(entry.fields));
}
</script>

<template>
    <div class="calendar" :class="{ 'is-embed': isEmbed }">
        <header v-if="!isEmbed" class="calendar-bar">
            <div class="calendar-nav">
                <button class="calendar-button" type="button" aria-label="Previous" @click="step(-1)">‹</button>
                <button class="calendar-button" type="button" @click="goToday">Today</button>
                <button class="calendar-button" type="button" aria-label="Next" @click="step(1)">›</button>
            </div>
            <h2 class="calendar-heading">{{ heading }}</h2>
            <div class="calendar-modes">
                <button
                    v-for="option in ['month', 'week', 'day'] as Mode[]"
                    :key="option"
                    class="calendar-button"
                    :class="{ 'is-active': mode === option }"
                    type="button"
                    @click="mode = option"
                >
                    {{ option[0].toUpperCase() + option.slice(1) }}
                </button>
                <button v-if="canEdit" class="calendar-button is-primary" type="button" @click="createEvent(anchor)">
                    New event
                </button>
            </div>
        </header>

        <p v-if="status === 'failed'" class="calendar-note">
            The entries could not be read.
            <button class="calendar-button" type="button" @click="load()">Try again</button>
        </p>
        <p v-else-if="truncated" class="calendar-note">
            This calendar has more entries than one view reads; the most recent are shown.
        </p>

        <template v-if="isEmbed">
            <ul class="agenda">
                <li v-for="entry in agenda" :key="entry.container.id" class="agenda-row">
                    <button class="agenda-button" type="button" @click="ctx.ui.open(entry.container.id)">
                        <span class="agenda-day">{{ agendaDay(entry) }}</span>
                        <span class="agenda-title">{{ entry.title }}</span>
                        <span class="agenda-when">{{ whenLabel(entry) }}</span>
                    </button>
                </li>
                <li v-if="agenda.length === 0 && status === 'ready'" class="agenda-empty">Nothing coming up.</li>
            </ul>
        </template>

        <MonthGrid
            v-else-if="mode === 'month'"
            :entries="entries"
            :anchor="anchor"
            :today="now"
            :week-starts-on="weekStartsOn"
            :locale="locale"
            :can-edit="canEdit"
            @open="ctx.ui.open($event)"
            @create="createEvent($event)"
            @day="openDay"
        />
        <TimeGrid
            v-else
            :entries="entries"
            :days="days"
            :today="now"
            :now="now"
            :locale="locale"
            :can-edit="canEdit"
            @open="ctx.ui.open($event)"
            @create="createEvent($event)"
        />
    </div>
</template>
