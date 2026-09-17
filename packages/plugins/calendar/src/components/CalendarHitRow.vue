<script setup lang="ts">
import { calendarOfHit, containerLoader } from "../lib/hits";
import { CANCELLED_TITLE } from "../lib/chip";
import { formatWhen, isCancelled, readEvent, startsAt, type EventFields } from "../lib/model";
import { markWords, queryWords } from "@note/ui/lib/snippet";
import { MarkedText } from "@note/ui/snippet";
import type { ContainerSearchHit, HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, shallowRef, watch } from "vue";

/**
 * One appointment, drawn as an appointment (ADR 0059).
 *
 * The shell's row is icon, title, path, snippet, and for an event that is a title and a breadcrumb
 * through two folders this plugin invented — with **no date on it anywhere**. A list of appointments
 * with no dates is a list somebody has to open one by one to read, and "when" is the only question
 * anybody has ever asked of a calendar.
 *
 * So it is the embed's shape (`EventEmbed.vue`), which is already this product's way of drawing an
 * appointment inside something else: the date block, the title, and the when spelled out underneath.
 * A result and the card it will land on look like the same event.
 *
 * The fields are fetched — the index writes an event's *title* into `search_document` and nothing
 * else, so a start date cannot come with the hit — and `containerLoader` makes that one request for
 * the whole page. Until it answers the row is a title and where it is, which is what the hit carries.
 */
const props = defineProps<{
    hit: ContainerSearchHit;
    ctx: HitRowContext;
    /**
     * Which calendar, already relative to where the reader is standing (ADR 0064). The shell works it
     * out; this row drops the year and the month, which are filing rather than a place.
     */
    location: HitLocation;
    /** What was searched for, so the words can be marked in the names this row draws. */
    query?: string;
}>();
/** The query's words, marked in the names and places below; the snippet arrives marked already. */
const words = computed(() => queryWords(props.query ?? ""));

const container = shallowRef<Container>();

watch(
    () => props.hit.containerId,
    (id) => {
        container.value = undefined;
        if (id) {
            void containerLoader(props.ctx)(id).then((found) => {
                if (props.hit.containerId === id) {
                    container.value = found;
                }
            });
        }
    },
    { immediate: true }
);

const fields = computed<EventFields | undefined>(() =>
    container.value ? readEvent(container.value.config) : undefined
);

/**
 * The date block, which is the row's answer before anybody reads a word of it.
 *
 * `undefined` while the container is on its way, and for an entry whose start will not parse — the
 * block is still drawn, empty, because twenty rows that each grow a box a moment after they appear is
 * a list that jumps under the pointer.
 */
const when = computed(() => {
    const begins = fields.value ? startsAt(fields.value) : undefined;
    if (!begins || Number.isNaN(begins.getTime())) {
        return undefined;
    }
    const locale = props.ctx.platform.locale;
    return {
        day: new Intl.DateTimeFormat(locale, { day: "numeric" }).format(begins),
        month: new Intl.DateTimeFormat(locale, { month: "short" }).format(begins)
    };
});

/**
 * Called off, in the same two ways the embed says it: grey and struck through, and the word.
 *
 * A result list is where it matters most. Everywhere else the reader is looking at one appointment
 * and can be told about it at length; here they are scanning twenty rows for the one they want, and a
 * cancelled meeting that looks exactly like a live one is a row somebody opens to find out.
 *
 * `false` while the container is on its way, like everything else here that comes out of the fields:
 * the index carries a title and nothing more.
 */
const cancelled = computed(() => (fields.value ? isCancelled(fields.value) : false));

const spelled = computed(() => {
    if (!fields.value) {
        return "";
    }
    const written = formatWhen(fields.value, props.ctx.platform.locale);
    return cancelled.value ? `Cancelled · ${written}` : written;
});

const place = computed(() => calendarOfHit(props.location));
</script>

<template>
    <div class="flex min-w-0 items-start gap-2" data-testid="calendar-hit">
        <span
            class="flex min-w-8 shrink-0 flex-col items-center justify-center rounded-[calc(var(--radius)-2px)] bg-muted px-1 py-0.5 leading-[1.1]"
            data-testid="calendar-hit-when"
            aria-hidden="true"
        >
            <span class="text-[0.8125rem] font-semibold">{{ when?.day ?? "·" }}</span>
            <span class="text-[0.5625rem] text-muted-foreground uppercase">{{ when?.month ?? "" }}</span>
        </span>
        <span class="flex min-w-0 flex-1 flex-col gap-[0.05rem]">
            <!--
                The title, and which calendar — and the calendar shrinks to nothing as the reader gets
                closer to it (ADR 0064): "Work calendar" in the palette, nothing in the calendar's own
                panel.
            -->
            <span class="flex min-w-0 items-baseline gap-2 text-[0.8125rem]">
                <MarkedText
                    :text="markWords(hit.title || 'Untitled event', words)"
                    :class="`truncate font-semibold ${cancelled ? CANCELLED_TITLE : ''}`"
                />
                <MarkedText
                    v-if="place"
                    :text="markWords(place, words)"
                    class="min-w-0 shrink-[9] truncate text-[0.75rem] text-muted-foreground"
                    data-testid="calendar-hit-where"
                />
            </span>
            <!--
                Spelled out under the block rather than only in it: the block cannot say a year, a
                time, or that something runs from Tuesday to Thursday, and those are the differences
                between two appointments with the same name.
            -->
            <span v-if="spelled" class="truncate text-[0.75rem] text-muted-foreground">
                {{ spelled }}<template v-if="fields?.location"> · {{ fields.location }}</template>
            </span>
            <MarkedText
                v-if="hit.snippet"
                :text="hit.snippet"
                class="line-clamp-2 text-[0.75rem] text-muted-foreground"
            />
        </span>
    </div>
</template>
