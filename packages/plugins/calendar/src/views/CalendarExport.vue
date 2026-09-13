<script setup lang="ts">
import { loadEntries, maxEntries, type CalendarEntry } from "../lib/events";
import { formatWhen, startsAt } from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { ref } from "vue";

/**
 * The printable projection of a calendar (§5): the entries as an agenda, grouped by day.
 *
 * Not the month grid. A grid printed to A4 is six rows of cells with three words in each and the
 * rest of the appointment cut off — the picture survives and the information does not. An agenda
 * prints what an agenda is for: everything, in order, in full.
 *
 * **Everything**, which is why this is the one reader that asks for no window: it walks every year
 * and month folder there is. That is the right cost here — an export of a calendar that quietly
 * omitted the years either side of today would be a worse thing than a slow one — and it is the
 * reason it belongs in the render service's browser rather than in somebody's tab.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const groups = ref<{ day: string; entries: CalendarEntry[] }[]>([]);
/**
 * Whether `loadEntries` stopped at its ceiling. The whole point of this projection is that it is
 * complete, so a printed agenda that is not says so on the page rather than ending as if it were.
 */
const truncated = ref(false);
const locale = props.ctx.platform.locale;

void loadEntries(props.ctx.containers, props.ctx.containerId).then((result) => {
    const byDay = new Map<string, CalendarEntry[]>();
    const format = new Intl.DateTimeFormat(locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric"
    });
    for (const entry of result.entries) {
        const key = format.format(startsAt(entry.fields));
        const list = byDay.get(key);
        if (list) {
            list.push(entry);
        } else {
            byDay.set(key, [entry]);
        }
    }
    groups.value = [...byDay].map(([day, entries]) => ({ day, entries }));
    truncated.value = result.truncated;
});
</script>

<template>
    <div class="bg-background p-4 text-foreground">
        <h1 class="text-[1.25rem]">{{ ctx.container.value.title || "Calendar" }}</h1>
        <p v-if="truncated" class="mb-3 text-[0.875rem] text-muted-foreground" data-testid="calendar-export-truncated">
            This calendar has more than {{ maxEntries.toLocaleString(locale) }} entries, and only that many are included
            here.
        </p>
        <section v-for="group in groups" :key="group.day">
            <h2 class="mb-1 text-[0.9375rem]">{{ group.day }}</h2>
            <ul class="mt-0 mr-0 mb-3 ml-0 pl-5">
                <li v-for="entry in group.entries" :key="entry.container.id">
                    <strong>{{ entry.title }}</strong>
                    <span> — {{ formatWhen(entry.fields, locale) }}</span>
                    <span v-if="entry.fields.location"> — {{ entry.fields.location }}</span>
                </li>
            </ul>
        </section>
    </div>
</template>
