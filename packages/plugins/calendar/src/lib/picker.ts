/**
 * The card the date and go-to pickers are drawn on, and the two marks inside them.
 *
 * Shared for the same reason `chip.ts` is: these appear in three components (`DateField`,
 * `PeriodPicker`, `TimeField`) and are one thing seen three times. `TimeField`'s copy had already
 * drifted — a `rounded-lg` where the others use the plugin's own radius — which is what a class list
 * pasted a third time does.
 *
 * As in `chip.ts`, any property more than one state has an opinion about is decided by an `if` and
 * emitted once: two utilities for the same property in one class list are resolved by the order
 * Tailwind emits them in, not the order they are written.
 */

/**
 * A card over the form, in **viewport** coordinates.
 *
 * `fixed` is load-bearing: everything wearing this places itself with `left`/`top` from a
 * `getBoundingClientRect`, and before it said so the picker laid itself out *inside* the row it
 * belongs to — the month grid shoved the Ends field down the page and squeezed the time box to
 * nothing. Width and padding are the caller's, because a month grid and a list of times are not the
 * same size.
 */
export const POPOVER_CARD =
    "fixed z-50 rounded-[var(--radius)] border border-border bg-popover text-popover-foreground " +
    "shadow-[0_8px_24px_rgb(0_0_0/12%)]";

/** Shared by every button in a picker: no chrome of its own, and figures of equal width. */
const CELL = "cursor-pointer border border-transparent bg-transparent font-[inherit] tabular-nums";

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

    if (state.active) {
        out.push("border-primary bg-primary text-primary-foreground");
    } else if (state.today) {
        out.push("border-primary font-bold text-primary opacity-100 hover:bg-accent hover:text-accent-foreground");
    } else if (state.otherMonth) {
        out.push("text-muted-foreground opacity-65 hover:bg-accent hover:text-accent-foreground");
    } else {
        out.push("text-foreground hover:bg-accent hover:text-accent-foreground");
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
