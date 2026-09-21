import type { EditorView } from "@codemirror/view";
import { formatTimestamp, TIMESTAMP_FORMAT_LABELS, timestampMarkup, type TimestampFormat } from "@note/editor-model";
import * as chrono from "chrono-node";
import { closeMenu } from "./menu.js";

/**
 * The timestamp picker: a month, a clock and the formats, opened by `/time` and by a click on a pill.
 *
 * It replaced a menu of seven rows — the moment `/time` was followed by, in each format — which was
 * fine for somebody who already knew what to type and useless to anybody who did not: bare `/time`
 * offered *now* seven ways, and a date next Thursday meant knowing that chrono reads "thu 14:00"
 * (reported 2026-09-21: "not just a list of few options"). The typed half is kept as the first field,
 * because it is still the fastest way in for a person who knows it, and everything it reads shows up
 * in the month and the clock beside it, so the two teach each other.
 *
 * Plain DOM like the editor's own menu (`menu.ts`), and for the same reason: the editor half of this
 * package has no Vue in it, and a date picker is not a reason to make the editor core depend on the
 * shell's component library. Styled in `style.css` (`.cm-note-timepicker`), adopted into the host's
 * root.
 */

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

/** The first weekday of the reader's week, 0 = Sunday. `Intl` knows it per locale; Monday otherwise. */
function weekStart(): number {
    try {
        const locale = new Intl.Locale(new Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & {
            getWeekInfo?: () => { firstDay: number };
            weekInfo?: { firstDay: number };
        };
        // 1 is Monday and 7 is Sunday there; 0 is Sunday here, as in `Date.getDay`.
        const info = locale.getWeekInfo?.() ?? locale.weekInfo;
        return info ? info.firstDay % 7 : 1;
    } catch {
        return 1;
    }
}

function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

export interface TimestampPickerOptions {
    /** The moment to start on; the next quarter hour when absent. */
    time?: number;
    format?: TimestampFormat;
    /** What the query field starts with — the words already typed after `/time`. */
    query?: string;
    /** Whether this replaces a timestamp that is there, which only changes what the button says. */
    editing?: boolean;
    /** For tests. */
    now?: Date;
}

let dismiss: (() => void) | undefined;

export function closeTimestampPicker(): void {
    dismiss?.();
    dismiss = undefined;
}

/**
 * Opens the picker at `from`, and on Insert replaces `from`–`to` with the markup.
 *
 * A new timestamp is followed by a space, as the slash command's rows always were, so typing goes on
 * after it; a timestamp being changed is replaced exactly, because the space after it is already there.
 */
export function openTimestampPicker(
    view: EditorView,
    from: number,
    to: number,
    options: TimestampPickerOptions = {}
): HTMLElement {
    closeTimestampPicker();
    closeMenu();

    const now = () => options.now ?? new Date();
    let selected = new Date(options.time ?? nextQuarter(now()));
    let shown = new Date(selected.getFullYear(), selected.getMonth(), 1);
    let format: TimestampFormat = options.format ?? "f";

    const root = document.createElement("div");
    root.className = "cm-note-timepicker";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", options.editing ? "Change the timestamp" : "Insert a timestamp");

    // --- the words ---------------------------------------------------------------------------------
    const query = document.createElement("input");
    query.type = "text";
    query.className = "cm-note-timepicker-query";
    query.placeholder = "Type a time — tomorrow 3pm, fri 10:00, in 2 hours";
    query.setAttribute("aria-label", "Type a date and time");
    query.spellcheck = false;
    query.value = options.query ?? "";

    const chips = document.createElement("div");
    chips.className = "cm-note-timepicker-chips";
    const quick: { label: string; at: () => Date }[] = [
        { label: "Now", at: () => now() },
        { label: "In 1 hour", at: () => new Date(nextQuarter(new Date(now().getTime() + 3_600_000 - 60_000))) },
        {
            label: `Tomorrow ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(2000, 0, 1, 9))}`,
            at: () => {
                const day = now();
                return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 9);
            }
        },
        {
            label: "Next week",
            at: () => {
                const day = now();
                const start = weekStart();
                const ahead = (start - day.getDay() + 7) % 7 || 7;
                return new Date(day.getFullYear(), day.getMonth(), day.getDate() + ahead, 9);
            }
        }
    ];
    for (const chip of quick) {
        const button = smallButton(chip.label, "cm-note-timepicker-chip");
        button.addEventListener("click", () => {
            query.value = "";
            query.removeAttribute("aria-invalid");
            select(chip.at(), true);
        });
        chips.appendChild(button);
    }

    // --- the month ---------------------------------------------------------------------------------
    const month = document.createElement("div");
    month.className = "cm-note-timepicker-month";
    const head = document.createElement("div");
    head.className = "cm-note-timepicker-month-head";
    const previous = smallButton("‹", "cm-note-timepicker-nav");
    previous.setAttribute("aria-label", "Previous month");
    const next = smallButton("›", "cm-note-timepicker-nav");
    next.setAttribute("aria-label", "Next month");
    const caption = document.createElement("span");
    caption.className = "cm-note-timepicker-caption";
    caption.setAttribute("aria-live", "polite");
    head.append(previous, caption, next);
    const grid = document.createElement("div");
    grid.className = "cm-note-timepicker-days";
    grid.setAttribute("role", "grid");
    month.append(head, grid);
    previous.addEventListener("click", () => {
        shown = new Date(shown.getFullYear(), shown.getMonth() - 1, 1);
        draw();
    });
    next.addEventListener("click", () => {
        shown = new Date(shown.getFullYear(), shown.getMonth() + 1, 1);
        draw();
    });

    // --- the clock ---------------------------------------------------------------------------------
    const clock = document.createElement("div");
    clock.className = "cm-note-timepicker-clock";
    const exact = document.createElement("input");
    exact.type = "time";
    exact.className = "cm-note-timepicker-exact";
    exact.setAttribute("aria-label", "Time");
    exact.addEventListener("input", () => {
        const [hours, minutes] = exact.value.split(":").map(Number);
        if (hours === undefined || minutes === undefined || Number.isNaN(hours) || Number.isNaN(minutes)) {
            return;
        }
        const at = new Date(selected);
        at.setHours(hours, minutes, 0, 0);
        select(at, false, false);
    });
    const hoursLabel = sectionLabel("Hour");
    const hours = document.createElement("div");
    hours.className = "cm-note-timepicker-hours";
    // Bare numbers in the reader's own hour cycle. "12 AM" is too wide for a cell, so a 12-hour clock
    // gets its two halves as labelled rows instead: a column on the left says which half a row is in.
    const twelve = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === true;
    const periods = new Intl.DateTimeFormat(undefined, { hour: "numeric", hour12: true });
    const periodOf = (hour: number) =>
        periods.formatToParts(new Date(2000, 0, 1, hour)).find((part) => part.type === "dayPeriod")?.value ?? "";
    hours.classList.toggle("is-twelve", twelve);
    for (let hour = 0; hour < 24; hour += 1) {
        if (twelve && hour % 6 === 0) {
            const period = document.createElement("span");
            period.className = "cm-note-timepicker-period";
            period.textContent = hour % 12 === 0 ? periodOf(hour) : "";
            hours.appendChild(period);
        }
        const label = twelve ? String(hour % 12 === 0 ? 12 : hour % 12) : pad(hour);
        const button = smallButton(label, "cm-note-timepicker-cell");
        button.dataset.hour = String(hour);
        button.addEventListener("click", () => {
            const at = new Date(selected);
            at.setHours(hour);
            select(at);
        });
        hours.appendChild(button);
    }
    const minutesLabel = sectionLabel("Minute");
    const minutes = document.createElement("div");
    minutes.className = "cm-note-timepicker-minutes";
    for (let minute = 0; minute < 60; minute += 5) {
        const button = smallButton(`:${pad(minute)}`, "cm-note-timepicker-cell");
        button.dataset.minute = String(minute);
        button.addEventListener("click", () => {
            const at = new Date(selected);
            at.setMinutes(minute, 0, 0);
            select(at);
        });
        minutes.appendChild(button);
    }
    clock.append(exact, hoursLabel, hours, minutesLabel, minutes);

    const body = document.createElement("div");
    body.className = "cm-note-timepicker-body";
    body.append(month, clock);

    // --- how it reads ------------------------------------------------------------------------------
    const formatsLabel = sectionLabel("Shown as — in each reader's own time zone");
    const formats = document.createElement("div");
    formats.className = "cm-note-timepicker-formats";
    formats.setAttribute("role", "radiogroup");
    formats.setAttribute("aria-label", "Format");
    const formatButtons = new Map<TimestampFormat, HTMLButtonElement>();
    for (const letter of FORMAT_ORDER) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "cm-note-timepicker-format";
        button.setAttribute("role", "radio");
        button.dataset.format = letter;
        const preview = document.createElement("span");
        preview.className = "cm-note-timepicker-preview";
        const name = document.createElement("span");
        name.className = "cm-note-timepicker-format-name";
        name.textContent = TIMESTAMP_FORMAT_LABELS[letter];
        button.append(preview, name);
        button.addEventListener("click", () => {
            format = letter;
            draw();
        });
        button.addEventListener("dblclick", () => {
            format = letter;
            commit();
        });
        formatButtons.set(letter, button);
        formats.appendChild(button);
    }

    const footer = document.createElement("div");
    footer.className = "cm-note-timepicker-footer";
    const cancel = smallButton("Cancel", "cm-note-timepicker-cancel");
    cancel.addEventListener("click", () => {
        closeTimestampPicker();
        view.focus();
    });
    const insert = smallButton(options.editing ? "Update" : "Insert", "cm-note-timepicker-insert");
    insert.addEventListener("click", () => commit());
    footer.append(cancel, insert);

    root.append(query, chips, body, formatsLabel, formats, footer);

    // --- behaviour ---------------------------------------------------------------------------------

    /** `follow` moves the month to the new day; `touchExact` rewrites the time field (not while typing in it). */
    function select(at: Date, follow = true, touchExact = true): void {
        selected = new Date(Math.floor(at.getTime() / 1000) * 1000);
        if (follow) {
            shown = new Date(selected.getFullYear(), selected.getMonth(), 1);
        }
        draw(touchExact);
    }

    function draw(touchExact = true): void {
        const today = now();
        caption.textContent = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(shown);

        const start = weekStart();
        const cells: HTMLElement[] = [];
        const weekday = new Intl.DateTimeFormat(undefined, { weekday: "narrow" });
        const long = new Intl.DateTimeFormat(undefined, { weekday: "long" });
        for (let index = 0; index < 7; index += 1) {
            // 2023-01-01 was a Sunday, so day `n` of that week is weekday `n`.
            const sample = new Date(2023, 0, 1 + ((start + index) % 7));
            const cell = document.createElement("span");
            cell.className = "cm-note-timepicker-weekday";
            cell.textContent = weekday.format(sample);
            cell.title = long.format(sample);
            cells.push(cell);
        }
        const lead = (shown.getDay() - start + 7) % 7;
        const first = new Date(shown.getFullYear(), shown.getMonth(), 1 - lead);
        const dayLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
        for (let index = 0; index < 42; index += 1) {
            const day = new Date(first.getFullYear(), first.getMonth(), first.getDate() + index);
            const button = smallButton(String(day.getDate()), "cm-note-timepicker-day");
            button.setAttribute("aria-label", dayLabel.format(day));
            button.classList.toggle("is-outside", day.getMonth() !== shown.getMonth());
            button.classList.toggle("is-today", sameDay(day, today));
            const isSelected = sameDay(day, selected);
            button.classList.toggle("is-selected", isSelected);
            button.setAttribute("aria-selected", String(isSelected));
            button.tabIndex = isSelected ? 0 : -1;
            button.addEventListener("click", () => {
                const at = new Date(selected);
                at.setFullYear(day.getFullYear(), day.getMonth(), day.getDate());
                select(at);
            });
            cells.push(button);
        }
        grid.replaceChildren(...cells);

        for (const button of hours.querySelectorAll<HTMLElement>("[data-hour]")) {
            button.classList.toggle("is-selected", Number(button.dataset.hour) === selected.getHours());
        }
        for (const button of minutes.children) {
            (button as HTMLElement).classList.toggle(
                "is-selected",
                Number((button as HTMLElement).dataset.minute) === selected.getMinutes()
            );
        }
        if (touchExact) {
            exact.value = `${pad(selected.getHours())}:${pad(selected.getMinutes())}`;
        }

        const reference = today.getTime();
        for (const [letter, button] of formatButtons) {
            const on = letter === format;
            button.classList.toggle("is-selected", on);
            button.setAttribute("aria-checked", String(on));
            button.querySelector(".cm-note-timepicker-preview")!.textContent = formatTimestamp(
                selected.getTime(),
                letter,
                reference
            );
        }
    }

    function commit(): void {
        const markup = timestampMarkup(selected.getTime(), format);
        const text = options.editing ? markup : `${markup} `;
        closeTimestampPicker();
        // A new one leaves the caret after it, to go on typing; a changed one leaves the caret where
        // it was, so the paragraph it is in is not put under edit and turned back into markup.
        view.dispatch({
            changes: { from, to, insert: text },
            ...(options.editing ? {} : { selection: { anchor: from + text.length }, scrollIntoView: true }),
            userEvent: "input.timestamp"
        });
        view.focus();
    }

    query.addEventListener("input", () => {
        if (query.value.trim() === "") {
            query.removeAttribute("aria-invalid");
            return;
        }
        const time = readMoment(query.value, now());
        if (time === null) {
            query.setAttribute("aria-invalid", "true");
            return;
        }
        query.removeAttribute("aria-invalid");
        select(new Date(time));
    });

    root.addEventListener("keydown", (event) => {
        // Nothing typed in here is the editor's business: Ctrl-Z in the query field is the field's.
        event.stopPropagation();
        if (event.key === "Escape") {
            event.preventDefault();
            closeTimestampPicker();
            view.focus();
            return;
        }
        const target = event.target as HTMLElement;
        if (event.key === "Enter" && !(target instanceof HTMLButtonElement)) {
            event.preventDefault();
            commit();
            return;
        }
        // Arrows walk the days while the month has focus, as every date picker's do.
        if (grid.contains(target)) {
            const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
            if (step !== undefined) {
                event.preventDefault();
                const at = new Date(selected);
                at.setDate(at.getDate() + step);
                select(at);
                grid.querySelector<HTMLElement>(".is-selected")?.focus();
            }
        }
    });

    draw();

    // --- placement ---------------------------------------------------------------------------------
    // Beside the caret, in the editor's own frame, like the menu — then turned upwards when the viewport
    // has no room below. The viewport and not the editor, because in a document the editor is as tall
    // as the text and scrolls in the pane's ScrollArea, so "the editor's bottom" is nowhere near the
    // bottom of what can be seen.
    const parent = view.dom;
    parent.appendChild(root);
    const caret = view.coordsAtPos(from) ?? { left: parent.getBoundingClientRect().left, top: 0, bottom: 0 };
    const frame = parent.getBoundingClientRect();
    const height = root.offsetHeight;
    const width = root.offsetWidth;
    const below = caret.bottom + 6;
    const top = below + height > window.innerHeight && caret.top - 6 - height > 0 ? caret.top - 6 - height : below;
    const left = Math.max(4, Math.min(caret.left, window.innerWidth - width - 8));
    root.style.top = `${top - frame.top}px`;
    root.style.left = `${Math.max(0, left - frame.left)}px`;

    query.focus();
    if (query.value) {
        query.dispatchEvent(new Event("input"));
    }

    const onPointer = (event: Event): void => {
        // `composedPath`, because the picker is inside a shadow root and this listener is not — see
        // the long note on the same listener in `menu.ts`.
        if (!event.composedPath().includes(root)) {
            closeTimestampPicker();
        }
    };
    document.addEventListener("mousedown", onPointer, true);
    dismiss = () => {
        document.removeEventListener("mousedown", onPointer, true);
        root.remove();
    };
    return root;
}

function smallButton(label: string, className: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
}

function sectionLabel(text: string): HTMLElement {
    const label = document.createElement("div");
    label.className = "cm-note-timepicker-label";
    label.textContent = text;
    return label;
}
