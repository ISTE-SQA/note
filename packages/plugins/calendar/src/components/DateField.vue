<script setup lang="ts">
import { ChevronLeft, ChevronRight } from "@lucide/vue";
import { Button } from "@note/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { PICKER_FIELD } from "../lib/picker";
import MiniMonth from "./MiniMonth.vue";
import { addMonths, formatDay, sameMonth } from "../lib/model";
import { computed, ref, watch } from "vue";

/**
 * A day, chosen from a calendar of ours rather than from the browser's.
 *
 * `<input type="date">` is two problems. It draws the operating system's own popup — a different
 * control on every machine, in the platform's colours rather than ours, ignoring the theme — and it
 * only opens that popup from the little icon at the end, so a field that is focused and obviously
 * *the thing you are editing* shows nothing at all until you find and hit a nine-pixel target.
 *
 * So: **focusing the field opens the picker.** That is the whole point of the control being active.
 * It also opens on click and on the keys a combobox opens on, and closes on Escape, on a press
 * outside, and on picking a day.
 *
 * The value is `YYYY-MM-DD`, exactly what the input it replaces used, so callers keep the two halves
 * of a date-time they already had.
 *
 * **`PopoverAnchor`, not `PopoverTrigger`** — and that is the one thing worth knowing about the
 * markup. A trigger toggles on click, which is the wrong rule here twice over: a click on a focused
 * field would close the picker the focus had just opened, and the rule this control exists to have is
 * that *being active* is what shows the popup. An anchor positions and nothing else, so the opening
 * stays these three handlers and the closing becomes reka's — Escape, a press outside, and the layer
 * stack that keeps one Escape from also closing the form behind this.
 */
const props = defineProps<{
    /** `YYYY-MM-DD`. */
    modelValue: string;
    today: Date;
    weekStartsOn: number;
    locale: string;
    label: string;
    disabled?: boolean;
    /**
     * What to show when there is no date — "never", "no end".
     *
     * Without it an empty value reads as *a* date: the formatter has to print something, and what it
     * prints is the 1st of January. A field that says "1 Jan 2026" beside the words "— forever" is a
     * field contradicting itself, which is how the repeat control shipped for about ten minutes.
     */
    placeholder?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [value: string] }>();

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
function elementOf(value: unknown): HTMLButtonElement | undefined {
    if (value instanceof HTMLElement) {
        return value as HTMLButtonElement;
    }
    const root = (value as { $el?: unknown } | null | undefined)?.$el;
    return root instanceof HTMLElement ? (root as HTMLButtonElement) : undefined;
}

/** What every caller here wants: the `<button>` itself. */
const field = computed(() => elementOf(fieldRef.value));

const value = computed(() => {
    const [year, month, day] = props.modelValue.split("-").map(Number);
    const date = new Date(year || props.today.getFullYear(), (month || 1) - 1, day || 1);
    return Number.isNaN(date.getTime()) ? props.today : date;
});

/** The month on show, which the arrows move without changing the value. */
const shown = ref(new Date(value.value.getFullYear(), value.value.getMonth(), 1));

const empty = computed(() => !props.modelValue && Boolean(props.placeholder));

const display = computed(() =>
    empty.value
        ? props.placeholder!
        : new Intl.DateTimeFormat(props.locale, { day: "numeric", month: "short", year: "numeric" }).format(value.value)
);

const monthLabel = computed(() =>
    new Intl.DateTimeFormat(props.locale, { month: "long", year: "numeric" }).format(shown.value)
);

const transition = ref("picker-next");

function stepMonth(by: number): void {
    transition.value = by > 0 ? "picker-next" : "picker-previous";
    shown.value = addMonths(shown.value, by);
}

function open(): void {
    if (props.disabled || showing.value) {
        return;
    }
    // Always reopen on the month the value is in: the arrows are for browsing, and a field reopened
    // three months from where it points would be answering a question nobody asked.
    if (!sameMonth(shown.value, value.value)) {
        shown.value = new Date(value.value.getFullYear(), value.value.getMonth(), 1);
    }
    showing.value = true;
}

function close(): void {
    showing.value = false;
}

/**
 * Set while focus is being handed back to the field on purpose, so that doing so does not read as
 * "the user focused this" and reopen what was just closed.
 *
 * Focus events are dispatched synchronously by `focus()`, so the flag can be raised and dropped
 * around the call with nothing else able to run in between.
 */
let returning = false;

function pick(day: Date): void {
    emit("update:modelValue", formatDay(day));
    close();
    // Back to the field, so tabbing on from here goes where it would have without the popup.
    returning = true;
    field.value?.focus();
    returning = false;
}

/**
 * A focused field shows its picker — including when focus arrived by tabbing, which is the case the
 * icon-only native control has no answer for at all.
 */
function onFocus(): void {
    if (!returning) {
        open();
    }
}

function onKey(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
    }
}

// A field that becomes read-only while its popup is up must not keep it up.
watch(
    () => props.disabled,
    (disabled) => {
        if (disabled) {
            close();
        }
    }
);
</script>

<template>
    <Popover v-model:open="showing">
        <PopoverAnchor as-child>
            <Button
                ref="fieldRef"
                variant="outline"
                :class="[PICKER_FIELD, 'justify-start font-normal', empty && 'text-muted-foreground']"
                :data-open="showing ? '' : undefined"
                type="button"
                :disabled="disabled"
                :aria-label="`${props.label}: ${display}`"
                aria-haspopup="dialog"
                :aria-expanded="showing"
                @focus="onFocus"
                @click="open"
                @keydown="onKey"
            >
                {{ display }}
            </Button>
        </PopoverAnchor>

        <!-- Focus stays in the field while the picker is up — that is what `data-[open]` on it is
             drawing — so both of reka's auto-focus moves are declined. The way back to the field
             after a day is picked is `pick()`, which has to guard its own `focus()` against
             reopening what it just closed. -->
        <PopoverContent
            class="flex w-[16.5rem] flex-col gap-2 rounded-[var(--radius)] p-2.5 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            align="start"
            :aria-label="props.label"
            @open-auto-focus.prevent
            @close-auto-focus.prevent
        >
            <div class="flex items-center justify-between gap-1.5">
                <!-- The same arrow as the go-to picker's: `ghost`, square, the height of the month
                     it flanks. -->
                <Button variant="ghost" size="icon-sm" type="button" aria-label="Previous month" @click="stepMonth(-1)">
                    <ChevronLeft />
                </Button>
                <!-- A label here, not a control: this popup has no year pane to turn into. -->
                <span
                    class="flex-1 px-2 py-[0.1875rem] text-center font-[inherit] text-[0.875rem] font-semibold tabular-nums text-foreground"
                    >{{ monthLabel }}</span
                >
                <Button variant="ghost" size="icon-sm" type="button" aria-label="Next month" @click="stepMonth(1)">
                    <ChevronRight />
                </Button>
            </div>
            <!-- One month tall: no year pane to leave room for. -->
            <div class="relative grid overflow-hidden">
                <Transition :name="transition">
                    <div :key="shown.getTime()" class="picker-pane">
                        <MiniMonth
                            :month="shown"
                            :selected="value"
                            :today="today"
                            :week-starts-on="weekStartsOn"
                            :locale="locale"
                            @pick="pick"
                        />
                    </div>
                </Transition>
            </div>
        </PopoverContent>
    </Popover>
</template>
