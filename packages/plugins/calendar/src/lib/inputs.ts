import type { Ref } from "vue";
import { endsAt, formatDay, formatTime, fromDayAndTime, startsAt, type EventFields } from "./model.js";

/** The two halves of an event's start and end, as the strings `<input type="date">` and `time` hold. */
export interface DayAndTimeInputs {
    startDay: Ref<string>;
    startTime: Ref<string>;
    endDay: Ref<string>;
    endTime: Ref<string>;
}

/** Writes `value`'s start and end into the inputs; an all-day event shows its last day, not the day after. */
export function spreadInputs(inputs: DayAndTimeInputs, value: EventFields): void {
    const begins = startsAt(value);
    const ends = value.allDay ? new Date(endsAt(value).getTime() - 86_400_000) : endsAt(value);
    inputs.startDay.value = formatDay(begins);
    inputs.startTime.value = formatTime(begins);
    inputs.endDay.value = formatDay(ends);
    inputs.endTime.value = formatTime(ends);
}

/**
 * Reads the inputs back into `fields`' start and end. All-day events keep dates and drop the clock; a
 * timed end not after its start becomes an hour after it, and the end inputs are moved to say so.
 */
export function gatherInputs(inputs: DayAndTimeInputs, fields: EventFields): void {
    const { startDay, startTime, endDay, endTime } = inputs;
    if (fields.allDay) {
        fields.start = startDay.value;
        fields.end = endDay.value < startDay.value ? startDay.value : endDay.value;
        return;
    }
    const begins = fromDayAndTime(startDay.value, startTime.value || "09:00");
    let ends = fromDayAndTime(endDay.value || startDay.value, endTime.value || startTime.value || "10:00");
    if (ends.getTime() <= begins.getTime()) {
        ends = new Date(begins.getTime() + 60 * 60 * 1000);
        endDay.value = formatDay(ends);
        endTime.value = formatTime(ends);
    }
    fields.start = begins.toISOString();
    fields.end = ends.toISOString();
}
