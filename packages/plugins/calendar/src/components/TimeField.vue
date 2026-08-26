<script setup lang="ts">
import { Input } from "@note/ui/input";
import { PICKER_FIELD } from "../lib/picker";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { ScrollArea } from "@note/ui/scroll-area";
import { usesTwelveHourClock } from "../lib/locale";
import { computed, nextTick, ref, watch } from "vue";

/**
 * A time of day, chosen from a list rather than from the browser's spinner.
 *
 * The same two complaints as the date: `<input type="time">` draws the operating system's control,
 * and it only offers it from an icon — so the field you are editing looks inert. This is the list
 * every calendar shows instead, at quarter-hour steps, which is the resolution appointments are
 * actually made at.
 *
 * **It still takes typing.** A list is right for "half past two" and useless for 08:47, and unlike a
 * date a time is unambiguous to parse: `1430`, `14:30`, `2:30 pm` and `9` all mean something exact.
 * So the control is an input, the list narrows to what has been typed, and what it cannot read it
 * leaves alone rather than guessing.
 *
 * The value is `HH:MM` in 24-hour form — what the inputs it replaces used, and what
 * `fromDayAndTime` expects — however the locale writes it on screen.
 */
const props = defineProps<{
    /** `HH:MM`, 24-hour. */
    modelValue: string;
    locale: string;
    label: string;
    disabled?: boolean;
}>();

const emit = defineEmits<{ "update:modelValue": [value: string] }>();

/** Quarter hours: fine enough for a 45-minute call, few enough to scan. */
const step = 15;

const showing = ref(false);
const fieldRef = ref<unknown>();

/**
 * The rendered element, not the component.
 *
 * `ref` on a component gives Vue the *instance*, and this control drives its popup from the real
 * node — `getBoundingClientRect` to place it, `focus` to hand focus back. Reading `$el` is what turns
 * one into the other. It cost a `getBoundingClientRect is not a function` at runtime, which nothing
 * typechecked: a template ref's declared type is not checked against what the template puts in it.
 */
function elementOf(value: unknown): HTMLInputElement | undefined {
    if (value instanceof HTMLElement) {
        return value as HTMLInputElement;
    }
    const root = (value as { $el?: unknown } | null | undefined)?.$el;
    return root instanceof HTMLElement ? (root as HTMLInputElement) : undefined;
}

/** What every caller here wants: the `<input>` itself. */
const field = computed(() => elementOf(fieldRef.value));
const list = ref<HTMLElement>();

/** What is in the box while it is being typed into; the model only moves when it parses. */
const typed = ref("");

const formatter = computed(
    () =>
        new Intl.DateTimeFormat(props.locale, {
            hour: "2-digit",
            minute: "2-digit",
            hour12: usesTwelveHourClock(props.locale)
        })
);

function show(value: string): string {
    const [hours, minutes] = value.split(":").map(Number);
    if (!Number.isFinite(hours)) {
        return value;
    }
    return formatter.value.format(new Date(2026, 0, 1, hours, minutes || 0));
}

/** Every quarter hour of the day, as the stored value and as this locale writes it. */
const options = computed(() =>
    Array.from({ length: (24 * 60) / step }, (_, index) => {
        const minutes = index * step;
        const value = `${`${Math.floor(minutes / 60)}`.padStart(2, "0")}:${`${minutes % 60}`.padStart(2, "0")}`;
        return { value, label: show(value) };
    })
);

/**
 * Whether what is in the box is something the user typed, as opposed to the value it already had.
 *
 * Without this the list narrows the instant it opens — the box says "09:00 AM", which matches
 * exactly one of ninety-six rows — so a field opened to *change* the time offered only the time it
 * already was.
 */
const filtering = ref(false);

/**
 * What the list shows. Typing narrows it — "14" leaves the four quarters of that hour, "2 p" leaves
 * the afternoon — because scrolling ninety-six rows to find one is not choosing, it is hunting.
 */
const matching = computed(() => {
    const needle = typed.value.trim().toLowerCase();
    if (!needle || !filtering.value || !showing.value) {
        return options.value;
    }
    const hit = options.value.filter(
        (option) => option.label.toLowerCase().includes(needle) || option.value.startsWith(needle)
    );
    return hit.length > 0 ? hit : options.value;
});

/**
 * Reads what somebody typed. Deliberately generous — `9`, `930`, `9:30`, `9.30`, `21:30`, `9 pm` —
 * and deliberately silent when it cannot: a field that rewrote "9:3" into something as you typed the
 * "0" would be worse than one that waits.
 */
function parse(input: string): string | null {
    const text = input.trim().toLowerCase();
    if (!text) {
        return null;
    }
    const pm = /p\.?m\.?$/.test(text);
    const am = /a\.?m\.?$/.test(text);
    const digits = text.replace(/[^\d:.]/g, "").replace(".", ":");
    const [rawHours, rawMinutes] = digits.includes(":")
        ? digits.split(":")
        : digits.length > 2
          ? [digits.slice(0, digits.length - 2), digits.slice(-2)]
          : [digits, "0"];

    let hours = Number(rawHours);
    const minutes = Number(rawMinutes || 0);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes > 59 || hours > 23) {
        return null;
    }
    if (pm && hours < 12) {
        hours += 12;
    }
    if (am && hours === 12) {
        hours = 0;
    }
    return `${`${hours}`.padStart(2, "0")}:${`${minutes}`.padStart(2, "0")}`;
}

async function open(): Promise<void> {
    if (props.disabled || showing.value) {
        return;
    }
    filtering.value = false;
    showing.value = true;
    // Selected, so typing replaces the time rather than appending to it.
    field.value?.select();
    await nextTick();
    // Open on the value, not at midnight: a list that always starts at 00:00 makes the afternoon a
    // scroll away from every field that already says half past two.
    list.value?.querySelector<HTMLElement>(".is-active")?.scrollIntoView({ block: "center" });
}

/**
 * Reka's own dismissals come through here — Escape and a press outside — and the reset is the point of
 * it: what is in the box goes back to the value. Without that, closing a picker on a half-typed `1`
 * leaves the `1` sitting in the field looking like an edit that was accepted.
 *
 * `choose()` sets `showing` directly and does its own reset, so it does not come through here.
 */
function close(): void {
    showing.value = false;
    filtering.value = false;
    // Whatever is in the box goes back to the value: an unparseable half-typed time is not an edit.
    typed.value = show(props.modelValue);
}

/** See `DateField`: handing focus back must not read as the user focusing it and reopen the list. */
let returning = false;

function choose(value: string): void {
    emit("update:modelValue", value);
    typed.value = show(value);
    showing.value = false;
    filtering.value = false;
    returning = true;
    field.value?.focus();
    returning = false;
}

function onFocus(): void {
    if (!returning) {
        void open();
    }
}

function onInput(): void {
    filtering.value = true;
    const parsed = parse(typed.value);
    if (parsed) {
        emit("update:modelValue", parsed);
    }
}

function onKey(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" && !showing.value) {
        event.preventDefault();
        void open();
        return;
    }
    if (event.key === "Enter") {
        event.preventDefault();
        const parsed = parse(typed.value) ?? matching.value[0]?.value;
        if (parsed) {
            choose(parsed);
        }
    }
}

watch(
    () => props.modelValue,
    (value) => {
        if (!showing.value) {
            typed.value = show(value);
        }
    },
    { immediate: true }
);

watch(
    () => props.disabled,
    (disabled) => {
        if (disabled) {
            showing.value = false;
        }
    }
);
</script>

<template>
    <!-- `min-w-28`, because this shares a row with a labelled date field that will take everything it
         is given: without a floor the clock ends up a 0px sliver at the end of the line. -->
    <Popover :open="showing" @update:open="(value: boolean) => value || close()">
        <PopoverAnchor as-child>
            <!-- The floor is on a wrapper rather than on the field, because `PICKER_FIELD` already
                 says `min-w-0` and two `min-width` utilities in one class list are resolved by the
                 order Tailwind emits them in rather than the order they are written (`picker.ts`).
                 It was lost when these popups were folded into one component, and the sliver the
                 comment above describes came straight back. -->
            <div class="flex min-w-28 flex-1">
                <Input
                    ref="fieldRef"
                    v-model="typed"
                    :class="PICKER_FIELD"
                    :data-open="showing ? '' : undefined"
                    type="text"
                    inputmode="numeric"
                    autocomplete="off"
                    :disabled="disabled"
                    :aria-label="props.label"
                    aria-haspopup="listbox"
                    :aria-expanded="showing"
                    @focus="onFocus"
                    @click="open"
                    @input="onInput"
                    @keydown="onKey"
                />
            </div>
        </PopoverAnchor>

        <!-- Focus stays in the box: this is a combobox, and the list is a suggestion beside what is
             being typed rather than somewhere to tab into. Both auto-focus moves declined, as in
             `DateField`. -->
        <PopoverContent
            class="w-34 rounded-[var(--radius)] p-1 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            align="start"
            @open-auto-focus.prevent
            @close-auto-focus.prevent
        >
            <!-- The cap is on the viewport rather than on the root: see `ContainerQuickPick`. About
                 eight rows, then it scrolls — enough to see the shape of an afternoon. -->
            <ScrollArea class="[&>[data-slot=scroll-area-viewport]]:max-h-56">
                <div ref="list" class="flex flex-col" role="listbox" :aria-label="props.label">
                    <button
                        v-for="option in matching"
                        :key="option.value"
                        class="cursor-pointer rounded-[calc(var(--radius)/2)] border-0 bg-none px-2 py-[0.3rem] text-left font-[inherit] text-[0.8125rem] tabular-nums text-inherit hover:bg-accent hover:text-accent-foreground data-[active]:bg-primary data-[active]:text-primary-foreground"
                        :data-active="option.value === modelValue ? '' : undefined"
                        type="button"
                        role="option"
                        :aria-selected="option.value === modelValue"
                        @mousedown.prevent
                        @click="choose(option.value)"
                    >
                        {{ option.label }}
                    </button>
                </div>
            </ScrollArea>
        </PopoverContent>
    </Popover>
</template>
