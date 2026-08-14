<script setup lang="ts">
import { entriesOn, type CalendarEntry } from "./events";
import { usesTwelveHourClock } from "./locale";
import { dayPlacement, formatWhen, sameDay, startOfDay, startsAt } from "./model";
import { computed, onMounted, ref } from "vue";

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
    days: Date[];
    today: Date;
    now: Date;
    locale: string;
    canEdit: boolean;
}>();

const emit = defineEmits<{ open: [id: string]; create: [at: Date] }>();

const hours = Array.from({ length: 24 }, (_, hour) => hour);

const hourLabels = computed(() => {
    const twelve = usesTwelveHourClock(props.locale);
    const format = new Intl.DateTimeFormat(props.locale, { hour: "numeric", hour12: twelve });
    return hours.map((hour) => format.format(new Date(2026, 0, 1, hour, 0, 0)));
});

const dayLabels = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { weekday: "short", day: "numeric" });
    return props.days.map((day) => format.format(day));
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

/** The red line: where "now" is in today's column, as a percentage of the day. */
const nowOffset = computed(() => {
    const from = startOfDay(props.now).getTime();
    return ((props.now.getTime() - from) / (24 * 60 * 60 * 1000)) * 100;
});

function showsNow(day: Date): boolean {
    return sameDay(day, props.now);
}

/**
 * A click on empty space in a column is a new event at the hour it landed on — the gesture every
 * calendar has, and the reason the grid is made of hour-sized targets rather than one canvas.
 */
function createAt(day: Date, hour: number): void {
    const at = startOfDay(day);
    at.setHours(hour);
    emit("create", at);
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
    const element = body.value;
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
    <div class="grid" :class="{ 'is-single': days.length === 1 }">
        <div class="grid-head">
            <div class="grid-gutter-head"></div>
            <div
                v-for="(day, index) in days"
                :key="day.toISOString()"
                class="grid-dayhead"
                :class="{ 'is-today': sameDay(day, today) }"
            >
                {{ dayLabels[index] }}
            </div>
        </div>

        <div class="grid-allday">
            <div class="grid-gutter-head grid-allday-label">All day</div>
            <div v-for="day in days" :key="day.toISOString()" class="grid-allday-cell">
                <button
                    v-for="entry in allDayOn(day)"
                    :key="entry.container.id"
                    class="chip is-allday"
                    type="button"
                    :title="blockLabel(entry)"
                    @click="emit('open', entry.container.id)"
                >
                    <span class="chip-title">{{ entry.title }}</span>
                </button>
            </div>
        </div>

        <div ref="body" class="grid-body">
            <div class="grid-gutter">
                <div v-for="(label, hour) in hourLabels" :key="hour" class="grid-hourlabel">
                    <span>{{ label }}</span>
                </div>
            </div>
            <div v-for="day in days" :key="day.toISOString()" class="grid-column">
                <div
                    v-for="hour in hours"
                    :key="hour"
                    class="grid-hour"
                    :class="{ 'is-clickable': canEdit }"
                    @click="canEdit && createAt(day, hour)"
                ></div>

                <button
                    v-for="entry in timedOn(day)"
                    :key="entry.container.id"
                    class="grid-block"
                    type="button"
                    :style="blockStyle(entry, day)"
                    :title="blockLabel(entry)"
                    @click.stop="emit('open', entry.container.id)"
                >
                    <span class="grid-block-time">{{ startLabel(entry) }}</span>
                    <span class="grid-block-title">{{ entry.title }}</span>
                </button>

                <div v-if="showsNow(day)" class="grid-now" :style="{ top: `${nowOffset}%` }"></div>
            </div>
        </div>
    </div>
</template>
