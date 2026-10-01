<script setup lang="ts">
import { Button } from "@note/ui/button";
import { DateField, formatDay, TimeField, weekStartsOn } from "@note/ui/date-time";
import { Input } from "@note/ui/input";
import { formatTimestamp, TIMESTAMP_FORMAT_LABELS, type TimestampFormat } from "@note/editor-model";
import { computed, ref, useTemplateRef } from "vue";
import { FORMAT_ORDER, nextQuarter, readMoment } from "./timestamp-moment.js";

/**
 * Choosing a moment for a `<t:…>`: the words, the calendar's own date and time fields, and the formats
 * drawn as they will read.
 *
 * Its own component so it can be drawn in two places: in a card at the caret (`TimestampPicker.vue`,
 * from `/time` and a click on a pill) and in the phone's panel in the keyboard's place (the shell's
 * `KeyboardTimePanel.vue`). Its layout rules are scoped here rather than in `style.css` for the second:
 * the shell does not load this package's stylesheet, and a scoped block goes wherever the component does.
 *
 * **The day and the time are the calendar's controls** (`@note/ui/date-time`), not a second picker:
 * the same month, the same quarter-hour list that still takes 08:47 typed, the same keyboard. A
 * product that asks "when?" two different ways in two places is two products (reported 2026-09-21).
 */
const props = withDefaults(
    defineProps<{
        time?: number;
        format?: TimestampFormat;
        query?: string;
        editing?: boolean;
        now?: Date;
        /** Whether there is a Cancel button. The phone's panel has a handle instead. */
        cancellable?: boolean;
    }>(),
    { time: undefined, format: undefined, query: undefined, editing: false, now: undefined, cancellable: true }
);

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

const queryBox = useTemplateRef<HTMLElement>("queryBox");

/** The words field, which is where somebody who knows what they want starts. */
defineExpose({ focusWords: (): void => queryBox.value?.querySelector("input")?.focus() });
</script>

<template>
    <div class="cm-note-timepicker-form" @keydown.enter="onEnter">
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
            <Button v-if="cancellable" variant="ghost" size="sm" type="button" @click="emit('close')"> Cancel </Button>
            <Button size="sm" type="button" data-testid="timestamp-insert" @click="commit">
                {{ editing ? "Update" : "Insert" }}
            </Button>
        </div>
    </div>
</template>

<style scoped>
.cm-note-timepicker-form {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
}

.cm-note-timepicker-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
}

.cm-note-timepicker-when {
    display: flex;
    gap: 0.375rem;
}

.cm-note-timepicker-label {
    margin-top: 0.25rem;
    font-size: 0.6875rem;
    font-weight: 500;
    color: var(--muted-foreground, inherit);
}

.cm-note-timepicker-formats {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px;
}

.cm-note-timepicker-format {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.05rem;
    min-width: 0;
    padding: 0.3rem 0.5rem;
    font: inherit;
    font-size: 0.8125rem;
    text-align: left;
    color: inherit;
    background: none;
    border: 1px solid transparent;
    border-radius: calc(var(--radius, 0.625rem) - 4px);
    cursor: pointer;
}

.cm-note-timepicker-format:hover {
    background: var(--accent, rgb(0 0 0 / 6%));
}

.cm-note-timepicker-format:focus-visible {
    outline: 2px solid var(--ring, currentColor);
    outline-offset: -1px;
}

.cm-note-timepicker-format.is-selected {
    background: var(--accent, rgb(0 0 0 / 6%));
    border-color: var(--primary, currentColor);
}

.cm-note-timepicker-preview {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
}

.cm-note-timepicker-format-name {
    font-size: 0.6875rem;
    color: var(--muted-foreground, inherit);
}

.cm-note-timepicker-footer {
    display: flex;
    justify-content: flex-end;
    gap: 0.375rem;
    padding-block: 0.5rem;
    border-top: 1px solid var(--border, currentColor);
    /* Insert stays in reach when the form scrolls — in the phone's panel it is taller than the panel. */
    position: sticky;
    bottom: 0;
    background: var(--popover, Canvas);
}
</style>
