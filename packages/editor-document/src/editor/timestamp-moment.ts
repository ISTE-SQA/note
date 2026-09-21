import type { TimestampFormat } from "@note/editor-model";
import * as chrono from "chrono-node";

/** Full date and time first — RocketChat's picker defaults to it — then the one people reach for next. */
export const FORMAT_ORDER: readonly TimestampFormat[] = ["f", "R", "t", "d", "D", "T", "F"];

/** The moment `query` names, to the second, or null when it names none. Empty is now. */
export function readMoment(query: string, now: Date = new Date()): number | null {
    const words = query.trim();
    if (words === "" || /^(now|jetzt)$/i.test(words)) {
        return Math.floor(now.getTime() / 1000) * 1000;
    }
    const options = { forwardDate: true };
    const found = chrono.parseDate(words, now, options) ?? chrono.de.parseDate(words, now, options);
    return found ? Math.floor(found.getTime() / 1000) * 1000 : null;
}

/** Where a new timestamp starts: the next quarter hour, which is what "a time" usually means. */
export function nextQuarter(now: Date = new Date()): number {
    const start = new Date(now);
    start.setSeconds(0, 0);
    start.setMinutes(Math.ceil((start.getMinutes() + 1) / 15) * 15);
    return start.getTime();
}
