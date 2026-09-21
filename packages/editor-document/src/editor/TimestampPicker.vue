<script setup lang="ts">
import { Button } from "@note/ui/button";
import { DateField, formatDay, TimeField, weekStartsOn } from "@note/ui/date-time";
import { Input } from "@note/ui/input";
import { anchorAt } from "@note/ui/lib/anchor";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { formatTimestamp, TIMESTAMP_FORMAT_LABELS, type TimestampFormat } from "@note/editor-model";
import { computed, nextTick, ref } from "vue";
import { FORMAT_ORDER, nextQuarter, readMoment } from "./timestamp-moment.js";

/**
 * The timestamp picker (`timestamp-picker.ts` mounts it): the words, the calendar's own date and time
 * fields, and the formats drawn as they will read.
 *
 * **The day and the time are the calendar's controls** (`@note/ui/date-time`), not a second picker:
 * the same month, the same quarter-hour list that still takes 08:47 typed, the same keyboard. A
 * product that asks "when?" two different ways in two places is two products (reported 2026-09-21).
 */
const props = defineProps<{
    /** Where the caret is, in viewport coordinates — what the card opens under. */
    at: { x: number; y: number; height: number };
    time?: number;
    format?: TimestampFormat;
    query?: string;
    editing?: boolean;
    now?: Date;
}>();

const emit = defineEmits<{ pick: [time: number, format: TimestampFormat]; close: [] }>();

const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
const weekStart = weekStartsOn(locale);
const now = () => props.now ?? new Date();
const today = now();

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

const initial = new Date(props.time ?? nextQuarter(now()));
const day = ref(formatDay(initial));
const clock = ref(`${pad(initial.getHours())}:${pad(initial.getMinutes())}`);
const format = ref<TimestampFormat>(props.format ?? "f");
const query = ref(props.query ?? "");
const unreadable = ref(false);

/** The moment the two fields name, to the minute — or the second, when it came in with seconds. */
const seconds = initial.getSeconds();
const moment = computed(() => {
    const [year, month, date] = day.value.split("-").map(Number);
    const [hours, minutes] = clock.value.split(":").map(Number);
    const at = new Date(year!, (month ?? 1) - 1, date ?? 1, hours ?? 0, minutes ?? 0, 0, 0);
    // Seconds survive only while nobody has touched the clock: a `T` edited to another day keeps them.
    if (at.getHours() === initial.getHours() && at.getMinutes() === initial.getMinutes()) {
        at.setSeconds(seconds);
    }
    return at.getTime();
});

function set(at: Date): void {
    day.value = formatDay(at);
    clock.value = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** From the element: `Input`'s model arrives after this listener (see `TimeField`'s `onInput`). */
function readQuery(event?: Event): void {
    const words = event ? (event.target as HTMLInputElement).value : query.value;
    if (words.trim() === "") {
        unreadable.value = false;
        return;
    }
    const found = readMoment(words, now());
    unreadable.value = found === null;
    if (found !== null) {
        set(new Date(found));
    }
}
if (query.value) {
    readQuery();
}

const hourLabel = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(new Date(2000, 0, 1, 9));
const quick: { label: string; at: () => Date }[] = [
    { label: "Now", at: () => now() },
    { label: "In 1 hour", at: () => new Date(nextQuarter(new Date(now().getTime() + 3_600_000 - 60_000))) },
    {
        label: `Tomorrow ${hourLabel}`,
        at: () => new Date(now().getFullYear(), now().getMonth(), now().getDate() + 1, 9)
    },
    {
        label: "Next week",
        at: () => {
            const ahead = (weekStart - now().getDay() + 7) % 7 || 7;
            return new Date(now().getFullYear(), now().getMonth(), now().getDate() + ahead, 9);
        }
    }
];

function useQuick(at: Date): void {
    query.value = "";
    unreadable.value = false;
    set(at);
}

const previews = computed(() =>
    FORMAT_ORDER.map((letter) => ({
        letter,
        preview: formatTimestamp(moment.value, letter, now().getTime()),
        name: TIMESTAMP_FORMAT_LABELS[letter]
    }))
);

function commit(): void {
    emit("pick", moment.value, format.value);
}

/**
 * Enter inserts — from the words, or from anywhere a field has not already spent it. The time list
 * takes Enter to choose a row and the date field to open, and both prevent it; a button's Enter is
 * its own click.
 */
function onEnter(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.target instanceof HTMLButtonElement) {
        return;
    }
    event.preventDefault();
    commit();
}

const reference = anchorAt(() => ({ x: props.at.x, y: props.at.y, width: 1, height: props.at.height }));

const queryBox = ref<HTMLElement>();

async function ready(): Promise<void> {
    await nextTick();
    // The words first: the date field opens its month on focus, which is right when somebody tabs to
    // it and wrong as the first thing this card does.
    queryBox.value?.querySelector("input")?.focus();
}

/**
 * The month and the time list are portalled, so reka reads a press in them as outside this card. A
 * hit inside a dismissable layer is a hit in a nested one — the calendar's `QuickCreate` does the
 * same, for the same two fields.
 */
function insideANestedPopup(event: CustomEvent<{ originalEvent: Event }>): void {
    const nested = event.detail.originalEvent
        .composedPath()
        .some((node) => node instanceof Element && node.matches("[data-dismissable-layer]"));
    if (nested) {
        event.preventDefault();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('close')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="cm-note-timepicker"
            side="bottom"
            align="start"
            :side-offset="6"
            :aria-label="editing ? 'Change the timestamp' : 'Insert a timestamp'"
            @open-auto-focus.prevent="ready"
            @keydown.enter="onEnter"
            @pointer-down-outside="insideANestedPopup"
            @focus-outside="insideANestedPopup"
        >
            <div ref="queryBox">
                <Input
                    v-model="query"
                    class="cm-note-timepicker-query"
                    type="text"
                    spellcheck="false"
                    autocomplete="off"
                    aria-label="Type a date and time"
                    placeholder="Type a time — tomorrow 3pm, fri 10:00"
                    :aria-invalid="unreadable ? 'true' : undefined"
                    @input="readQuery"
                />
            </div>

            <div class="cm-note-timepicker-chips">
                <Button
                    v-for="chip in quick"
                    :key="chip.label"
                    variant="outline"
                    size="xs"
                    type="button"
                    @click="useQuick(chip.at())"
                >
                    {{ chip.label }}
                </Button>
            </div>

            <div class="cm-note-timepicker-when">
                <DateField v-model="day" :today="today" :week-starts-on="weekStart" :locale="locale" label="Date" />
                <TimeField v-model="clock" :locale="locale" label="Time" />
            </div>

            <div class="cm-note-timepicker-label">Shown as — in each reader's own time zone</div>
            <div class="cm-note-timepicker-formats" role="radiogroup" aria-label="Format">
                <button
                    v-for="option in previews"
                    :key="option.letter"
                    type="button"
                    role="radio"
                    class="cm-note-timepicker-format"
                    :class="{ 'is-selected': option.letter === format }"
                    :aria-checked="option.letter === format"
                    :data-format="option.letter"
                    @click="format = option.letter"
                    @dblclick="
                        format = option.letter;
                        commit();
                    "
                >
                    <span class="cm-note-timepicker-preview">{{ option.preview }}</span>
                    <span class="cm-note-timepicker-format-name">{{ option.name }}</span>
                </button>
            </div>

            <div class="cm-note-timepicker-footer">
                <Button variant="ghost" size="sm" type="button" @click="emit('close')">Cancel</Button>
                <Button size="sm" type="button" data-testid="timestamp-insert" @click="commit">
                    {{ editing ? "Update" : "Insert" }}
                </Button>
            </div>
        </PopoverContent>
    </Popover>
</template>
