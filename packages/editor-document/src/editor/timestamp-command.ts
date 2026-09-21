import { startCompletion } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { formatTimestamp, TIMESTAMP_FORMAT_LABELS, timestampMarkup, type TimestampFormat } from "@note/editor-model";
import * as chrono from "chrono-node";
import type { SlashCommand, SlashResult } from "./slash.js";

/**
 * `/time tomorrow 3pm` — a `<t:…>` without knowing that `<t:…>` exists.
 *
 * RocketChat's answer is a modal with a date field, a time field, a format dropdown and a time zone
 * dropdown. This is the same choice made in the menu the command was typed into, as a search
 * (see {@link SlashCommand.search}): what follows `/time` is read as plain words, and the menu shows
 * that moment in every format **as it will look**, so choosing a format is choosing a picture of the
 * result rather than a letter. Bare `/time` is now.
 *
 * The words are read by chrono, in English and then German: "friday 10:00", "in 2 hours",
 * "next monday", "morgen 15 Uhr", "2026-10-01 14:00". A day without a year or a weekday without "last"
 * means the next one — a timestamp in a message is nearly always about something coming up.
 */

/** Full date and time first — RocketChat's picker defaults to it — then the one people reach for next. */
const ORDER: readonly TimestampFormat[] = ["f", "R", "t", "d", "D", "T", "F"];

export const timestampCommand: SlashCommand = {
    id: "time",
    label: "Timestamp",
    detail: "shown in each reader's time zone",
    keywords: ["date", "timestamp", "clock", "when", "datum", "uhrzeit"],
    /** Picked from the list bare: become `/time ` and show the formats for now, ready for a date. */
    apply(view, from, to) {
        view.dispatch({
            changes: { from, to, insert: "/time " },
            selection: { anchor: from + "/time ".length }
        });
        startCompletion(view);
    },
    search: async (query) => timestampResults(query)
};

export function timestampResults(query: string, now: Date = new Date()): SlashResult[] {
    const time = readMoment(query, now);
    if (time === null) {
        return [
            {
                id: "unreadable",
                label: `No date in “${query}”`,
                detail: "try “tomorrow 3pm” or “fri 10:00”",
                // Nothing to insert. Leaves the query where it is, to be corrected.
                apply: () => {}
            }
        ];
    }
    return ORDER.map((format) => ({
        id: format,
        label: formatTimestamp(time, format, now.getTime()),
        detail: TIMESTAMP_FORMAT_LABELS[format],
        apply: (view: EditorView, from: number, to: number) => {
            const markup = `${timestampMarkup(time, format)} `;
            view.dispatch({
                changes: { from, to, insert: markup },
                selection: { anchor: from + markup.length },
                scrollIntoView: true
            });
        }
    }));
}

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
