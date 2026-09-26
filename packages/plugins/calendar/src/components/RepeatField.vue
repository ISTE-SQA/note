<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { NumberInput } from "@note/ui/number-input";
import { Button } from "@note/ui/button";
import { DateField } from "@note/ui/date-time";
import { codeOf, describeRule, parseRule, writeRule, type Freq, type Recurrence } from "../lib/recurrence";
import { computed } from "vue";

/**
 * How often this happens (ADR 0029).
 *
 * Five choices and two details, which is the whole of what people write: never, daily, weekly,
 * monthly, yearly — then "every _n_" and "until". Everything richer that iCalendar can express is
 * still *kept*: a rule this control cannot draw is shown as the sentence it means, with the controls
 * disabled, so opening an invitation from Outlook and closing it again does not quietly turn "the
 * second Tuesday of every third month" into "monthly".
 *
 * The weekday and the day-of-month are not asked for. They come from the event's own start, which is
 * what every calendar does and what the rule means with no `BYDAY` in it: move the meeting to
 * Wednesday and the series moves with it.
 */

const props = defineProps<{
    /** The `RRULE` value, or empty. */
    modelValue: string;
    /** The event's start, which is what a rule with no `BYDAY` repeats on. */
    start: Date;
    locale: string;
    disabled?: boolean;
    /** All-day events take a date-only `UNTIL`, so the picker writes one. */
    allDay: boolean;
    weekStartsOn: number;
    today: Date;
}>();

const emit = defineEmits<{ "update:modelValue": [string] }>();

const rule = computed(() => (props.modelValue ? parseRule(props.modelValue) : undefined));

/**
 * Whether the five choices can express what is stored.
 *
 * A rule with parts this control does not offer — `BYSETPOS`, several weekdays, an ordinal weekday,
 * a `COUNT` — is shown rather than edited. Offering a control that would drop half of somebody's
 * rule the moment they touched anything else is worse than saying so.
 */
const simple = computed(() => {
    const current = rule.value;
    if (!current) {
        return !props.modelValue;
    }
    return (
        current.unknown.length === 0 &&
        current.count === undefined &&
        current.byMonth.length === 0 &&
        current.byMonthDay.length === 0 &&
        (current.byDay.length === 0 ||
            (current.freq === "WEEKLY" && current.byDay.length === 1 && current.byDay[0] === codeOf(props.start)))
    );
});

const frequency = computed(() => rule.value?.freq ?? "NONE");
const interval = computed(() => rule.value?.interval ?? 1);
const until = computed(() => {
    const value = rule.value?.until ?? "";
    return value ? value.slice(0, 10) : "";
});

const sentence = computed(() => (rule.value ? describeRule(rule.value, props.locale, props.start) : "Does not repeat"));

function emitRule(next: Partial<Recurrence> & { freq: Freq }): void {
    const current = rule.value;
    emit(
        "update:modelValue",
        writeRule({
            interval: 1,
            byDay: [],
            byMonthDay: [],
            byMonth: [],
            unknown: current?.unknown ?? [],
            ...(current?.until ? { until: current.until } : {}),
            ...next
        })
    );
}

function chooseFrequency(value: unknown): void {
    if (value === "NONE") {
        emit("update:modelValue", "");
        return;
    }
    emitRule({ freq: value as Freq, interval: interval.value });
}

function chooseInterval(value: number | undefined): void {
    // The box clamps to the declared 1..999 itself; what is left to decide here is the empty box,
    // which arrives as `undefined` and means "every one", not "no recurrence".
    const parsed = value === undefined || !Number.isFinite(value) ? 1 : Math.max(1, Math.min(Math.round(value), 999));
    const current = rule.value;
    if (!current) {
        return;
    }
    emitRule({ ...current, interval: parsed });
}

function chooseUntil(value: string): void {
    const current = rule.value;
    if (!current) {
        return;
    }
    const next = { ...current };
    if (!value) {
        delete next.until;
    } else {
        // A timed series ends at the end of that day, so a person who says "until the 3rd" gets the
        // occurrence on the 3rd. A date-only `UNTIL` already means exactly that.
        next.until = props.allDay ? value : new Date(`${value}T23:59:59`).toISOString();
    }
    emitRule(next);
}
</script>

<template>
    <div class="flex flex-col gap-2">
        <div class="flex items-center gap-2">
            <Select :model-value="frequency" :disabled="disabled || !simple" @update:model-value="chooseFrequency">
                <SelectTrigger class="w-[11rem]" aria-label="Repeat">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="NONE">Does not repeat</SelectItem>
                    <SelectItem value="DAILY">Daily</SelectItem>
                    <SelectItem value="WEEKLY">Weekly</SelectItem>
                    <SelectItem value="MONTHLY">Monthly</SelectItem>
                    <SelectItem value="YEARLY">Yearly</SelectItem>
                </SelectContent>
            </Select>

            <template v-if="rule && simple">
                <span class="text-[0.75rem] text-muted-foreground select-none">every</span>
                <NumberInput
                    class="w-[5.5rem]"
                    :min="1"
                    :max="999"
                    :model-value="interval"
                    :disabled="disabled"
                    aria-label="Repeat every"
                    @update:model-value="chooseInterval"
                />
            </template>
        </div>

        <div v-if="rule && simple" class="flex w-[19rem] items-center gap-2">
            <span class="text-[0.75rem] text-muted-foreground select-none">until</span>
            <DateField
                :model-value="until"
                :today="today"
                :week-starts-on="weekStartsOn"
                :locale="locale"
                :disabled="disabled"
                placeholder="forever"
                label="Repeat until"
                @update:model-value="chooseUntil"
            />
            <Button
                v-if="until && !disabled"
                variant="ghost"
                size="sm"
                type="button"
                aria-label="Repeat forever"
                @click="chooseUntil('')"
            >
                Clear
            </Button>
        </div>

        <p v-if="modelValue" class="m-0 text-[0.75rem] text-muted-foreground">
            {{ sentence }}<template v-if="!simple"> — this rule cannot be edited here, and is kept as it is.</template>
        </p>
    </div>
</template>
