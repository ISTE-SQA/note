<script setup lang="ts">
import { entriesOn, type CalendarEntry } from "./events";
import { formatWhen, monthGrid, sameDay, startsAt } from "./model";
import { computed } from "vue";

/**
 * The month (§7.9). Six weeks of day cells, each listing what happens on it.
 *
 * A cell shows at most {@link visibleChips} entries and then says how many it is not showing —
 * because the alternative is a cell that grows until the row does, and a month whose rows are
 * different heights is one where the eye cannot compare two weeks. The overflow is a button rather
 * than a label: it goes to that day, which is where the rest of them are.
 */
const props = defineProps<{
    entries: CalendarEntry[];
    anchor: Date;
    today: Date;
    weekStartsOn: number;
    locale: string;
    canEdit: boolean;
}>();

const emit = defineEmits<{ open: [id: string]; create: [day: Date]; day: [day: Date] }>();

const visibleChips = 3;

const weeks = computed(() => monthGrid(props.anchor, props.weekStartsOn));

const weekdayNames = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { weekday: "short" });
    return weeks.value[0].map((day) => format.format(day));
});

const dayNumber = new Intl.NumberFormat();

function cellEntries(day: Date): CalendarEntry[] {
    return entriesOn(props.entries, day);
}

function isOtherMonth(day: Date): boolean {
    return day.getMonth() !== props.anchor.getMonth();
}

function chipTime(entry: CalendarEntry): string {
    if (entry.fields.allDay) {
        return "";
    }
    return new Intl.DateTimeFormat(props.locale, { hour: "2-digit", minute: "2-digit" }).format(startsAt(entry.fields));
}

function chipTitle(entry: CalendarEntry): string {
    return `${entry.title} — ${formatWhen(entry.fields, props.locale)}`;
}
</script>

<template>
    <div class="month">
        <div class="month-weekdays">
            <div v-for="name in weekdayNames" :key="name" class="month-weekday">{{ name }}</div>
        </div>
        <div class="month-grid">
            <div v-for="(week, weekIndex) in weeks" :key="weekIndex" class="month-week">
                <div
                    v-for="day in week"
                    :key="day.toISOString()"
                    class="month-cell"
                    :class="{ 'is-other-month': isOtherMonth(day), 'is-today': sameDay(day, today) }"
                >
                    <div class="month-cell-head">
                        <button class="month-daynumber" type="button" @click="emit('day', day)">
                            {{ dayNumber.format(day.getDate()) }}
                        </button>
                        <button
                            v-if="canEdit"
                            class="month-add"
                            type="button"
                            :aria-label="`New event on ${day.toDateString()}`"
                            data-tip="New event"
                            @click="emit('create', day)"
                        >
                            +
                        </button>
                    </div>
                    <ul class="month-chips">
                        <li v-for="entry in cellEntries(day).slice(0, visibleChips)" :key="entry.container.id">
                            <button
                                class="chip"
                                :class="{ 'is-allday': entry.fields.allDay }"
                                type="button"
                                :title="chipTitle(entry)"
                                @click="emit('open', entry.container.id)"
                            >
                                <span v-if="chipTime(entry)" class="chip-time">{{ chipTime(entry) }}</span>
                                <span class="chip-title">{{ entry.title }}</span>
                            </button>
                        </li>
                        <li v-if="cellEntries(day).length > visibleChips">
                            <button class="month-more" type="button" @click="emit('day', day)">
                                {{ cellEntries(day).length - visibleChips }} more
                            </button>
                        </li>
                    </ul>
                </div>
            </div>
        </div>
    </div>
</template>
