/**
 * The card the date and go-to pickers are drawn on, and the two marks inside them.
 *
 * Shared because these appear in `DateField`, `TimeField`, `MiniMonth` and the calendar's go-to
 * `PeriodPicker`, and are one thing seen four times. `TimeField`'s copy had already
 * drifted — a `rounded-lg` where the others use the plugin's own radius — which is what a class list
 * pasted a third time does.
 *
 * As in the calendar's `chip.ts`, any property more than one state has an opinion about is decided by an `if` and
 * emitted once: two utilities for the same property in one class list are resolved by the order
 * Tailwind emits them in, not the order they are written.
 */

/** Shared by every button in a picker: no chrome of its own, and figures of equal width. */
const CELL = "cursor-pointer border font-[inherit] tabular-nums";

/** The ring both marks wear when tabbed to. `-outline-offset-1`, so it stays inside the cell. */
const FOCUS = "focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring";

export interface PickerCell {
    /** Where the calendar is pointed. */
    active?: boolean;
    /** Today. */
    today?: boolean;
    /** A day belonging to the month either side of the one shown. Days only. */
    otherMonth?: boolean;
}

/**
 * A day in the mini month, or a month in the twelve-month pane.
 *
 * **Two different questions, so two different marks**: filled is where the calendar is *pointed*, and
 * outlined is today. They coincide often enough that one of them alone would read as both — which is
 * why "today" is only drawn when it is not also the selection, and why the branches below are ordered
 * the way they are rather than stacked as variants.
 */
export function pickerCellClass(shape: "day" | "month", state: PickerCell = {}): string {
    const out = [CELL, FOCUS];
    out.push(
        shape === "day"
            ? "rounded-full py-1 text-[0.75rem]"
            : "rounded-[calc(var(--radius)-2px)] px-1 py-2 text-[0.8125rem]"
    );

    // Every branch names its own border colour and background, and `CELL` names neither. It used to
    // say `border-transparent bg-transparent` for all of them and let the active branch add
    // `bg-primary` on top — which worked only while these classes were compiled into the calendar's
    // own sheet, adopted after the shared one. Moved into `@note/ui`, both landed in one sheet,
    // `bg-transparent` was emitted second, and the chosen day stopped being drawn at all.
    if (state.active) {
        out.push("border-primary bg-primary text-primary-foreground");
    } else if (state.today) {
        out.push(
            "border-primary bg-transparent font-bold text-primary opacity-100 hover:bg-accent hover:text-accent-foreground"
        );
    } else if (state.otherMonth) {
        out.push(
            "border-transparent bg-transparent text-muted-foreground opacity-65 hover:bg-accent hover:text-accent-foreground"
        );
    } else {
        out.push("border-transparent bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground");
    }
    return out.join(" ");
}

/**
 * The field a picker hangs off — the date trigger (a `Button`) and the time box (an `Input`).
 *
 * Layout and the one typographic thing a clock needs, and no skin at all: it used to hold both, which
 * is how the two ended up different heights the moment one of them became `@note/ui`'s.
 *
 * `:focus` and not `:focus-visible`, because focus is the whole point of this control — the field
 * being active is what opens the picker, so it has to be obvious that it *is* active, whether the
 * focus arrived by tab or by pointer. `data-[open]` says the same thing while the popup is up.
 */
export const PICKER_FIELD =
    "w-full min-w-0 flex-1 tabular-nums focus:border-ring focus:outline-2 focus:-outline-offset-1 " +
    "focus:outline-ring data-[open]:border-ring data-[open]:outline-2 data-[open]:-outline-offset-1 " +
    "data-[open]:outline-ring";
