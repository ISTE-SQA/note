import type { EditorView } from "@codemirror/view";
import { formatTimestamp, TIMESTAMP_FORMAT_LABELS, timestampMarkup } from "@note/editor-model";
import type { SlashCommand, SlashResult } from "./slash.js";
import { FORMAT_ORDER, readMoment } from "./timestamp-moment.js";
import { openTimestampPicker } from "./timestamp-picker.js";

export { readMoment } from "./timestamp-moment.js";

/**
 * `/time` — a `<t:…>` without knowing that `<t:…>` exists.
 *
 * Picked bare, it opens the picker (`TimestampPicker.vue`): the calendar's own date and time fields,
 * and every format drawn as it will look. Followed by words — `/time tomorrow 3pm` — it is still a search, for the person who
 * knows what they want: the first row opens the picker on that moment, and the rest insert it
 * directly in each format. The words are read by chrono, in English and then German, and a day
 * without a year or a weekday without "last" means the next one — a timestamp in a message is nearly
 * always about something coming up.
 */
export const timestampCommand: SlashCommand = {
    id: "time",
    label: "Timestamp",
    detail: "pick a date and time",
    keywords: ["date", "timestamp", "clock", "when", "datum", "uhrzeit"],
    apply(view, from, to) {
        // The `/time` goes at once, so the picker's Cancel leaves the line as it was before the slash.
        view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
        openTimestampPicker(view, from, from);
    },
    search: async (query) => timestampResults(query)
};

/**
 * The rows `/time <words>` offers: first "Pick a date and time…", opening the picker (on the moment the
 * words name, if any), then one row per format inserting that moment directly when the words were read.
 */
export function timestampResults(query: string, now: Date = new Date()): SlashResult[] {
    const time = readMoment(query, now);
    const pick: SlashResult = {
        id: "pick",
        label: "Pick a date and time…",
        detail: time === null ? `nothing read in “${query}”` : formatTimestamp(time, "f", now.getTime()),
        apply: (view: EditorView, from: number, to: number) => {
            view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
            openTimestampPicker(view, from, from, { query, ...(time === null ? {} : { time }) });
        }
    };
    if (time === null) {
        return [pick];
    }
    return [
        pick,
        ...FORMAT_ORDER.map((format) => ({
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
        }))
    ];
}
