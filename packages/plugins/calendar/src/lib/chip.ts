/**
 * The bar an event is drawn as, in the month's lane layer and in the week's all-day band.
 *
 * A function rather than a class string, and rather than the CSS rule this used to be. Every property
 * that more than one state has an opinion about is decided **once**, by an `if`, and appears in the
 * output exactly once. That is not a style preference: two utilities for the same property in one
 * class list are resolved by the order Tailwind emits them in, not by the order they are written, so
 * `w-full` and `w-auto` side by side is a coin toss that changes between minor versions. It is also
 * how the first attempt at this file widened every chip in the last column of the month.
 *
 * Shared because a chip is one thing that appears in two views (`MonthGrid`, `TimeGrid`) and looked
 * it: the month's bars and the week's all-day chips were the same rule and have to stay the same
 * shape, or the same event changes appearance when you switch view.
 */

/**
 * The plugin's chip radius, once per corner, **written out**.
 *
 * It used to be one `RADIUS` constant interpolated into a class name, and the corners that came out
 * of that were square — in the month's lanes and in the week's all-day band, every chip, always.
 * Tailwind reads *source text*: it never runs this file, so what it saw where the class should have
 * been was a template placeholder, which is not a class, and it emitted no rule for the one that is.
 * The template then asked for a class that did not exist and got the default.
 *
 * Nothing in the type system can catch that, and neither can a test that asserts on the class list —
 * the string is right, and the stylesheet is what is missing. So the rule for this file is stronger
 * than "decide each property once": **a utility is written as one literal, whole**, and a constant
 * holds a finished class name rather than a fragment of one.
 */
const ROUND_LEFT = "rounded-l-[calc(var(--radius)-4px)]";
const ROUND_RIGHT = "rounded-r-[calc(var(--radius)-4px)]";

/**
 * `text-[0.75rem]` and not `text-xs`, here and everywhere in this plugin that a rule set a size and
 * nothing else. Tailwind's named sizes set a line height as well, and the rules these replaced
 * inherited theirs — so `text-xs` silently shortened every row it touched. An arbitrary value sets
 * the size alone, which is what was meant.
 */
const BASE =
    "flex min-w-0 cursor-pointer gap-[0.3125rem] overflow-hidden border-0 px-[0.3125rem] py-px " +
    "text-left font-[inherit] text-[0.75rem] whitespace-nowrap";

export interface ChipState {
    /** An all-day event, or a bar spanning more than one day: both are drawn filled. */
    filled?: boolean;
    /** Being dragged out and not saved yet. */
    pending?: boolean;
    /** Called off by whoever organised it: greyed out and struck through, but still on the day. */
    cancelled?: boolean;
    /** In the month's lane layer rather than in the week's all-day band. */
    lane?: boolean;
    continuesBefore?: boolean;
    continuesAfter?: boolean;
    /** The entry whose card is open: marked for as long as the card is up, so the card says what it is about. */
    selected?: boolean;
}

export function chipClass(state: ChipState = {}): string {
    const out = [BASE];

    /*
     * A bar in the lane layer fills the columns it was given with a hair of air around it; a chip in
     * the all-day band is one line in a stack and takes the whole width. Width, alignment and margin
     * are all decided here, in one place, for that reason.
     */
    if (state.lane) {
        out.push("h-[calc(var(--calendar-lane)-3px)] w-auto items-center self-center");
        /*
         * A run cut by the week boundary is drawn flat against it, and touching it. The square end is
         * the only thing on screen that says "this continues" — without it, Sunday and the following
         * Monday are two events with the same name.
         */
        out.push(state.continuesBefore ? "ml-0 rounded-l-none" : `ml-[2px] ${ROUND_LEFT}`);
        out.push(state.continuesAfter ? "mr-0 rounded-r-none" : `mr-[2px] ${ROUND_RIGHT}`);
    } else {
        out.push(`w-full items-baseline ${ROUND_LEFT} ${ROUND_RIGHT}`);
    }

    if (state.pending) {
        /*
         * The finished shape — same lane, same columns, same ends — because the question a drag asks
         * is "what will this look like", and a tinted range of cells answers a different one. The
         * dashed ring is the only difference and says the one thing the shape cannot: not saved yet.
         * It takes no pointers, so the drag drawing it goes on being drawn.
         */
        out.push("pointer-events-none cursor-default outline-1 outline-dashed -outline-offset-1");
        out.push(
            state.filled
                ? "bg-[color-mix(in_oklch,var(--brand)_78%,transparent)] text-brand-foreground " +
                      "outline-[color-mix(in_oklch,var(--brand-foreground)_70%,transparent)]"
                : "bg-[color-mix(in_oklch,var(--brand)_20%,transparent)] text-foreground outline-brand"
        );
    } else if (state.cancelled) {
        /*
         * A meeting that was called off is **kept, and drawn as not happening**: the day it was on is
         * a day you may still have kept free, and an event that simply vanished is one you go looking
         * for. So it holds its place and its shape, and loses the calendar's colour — grey, and struck
         * through.
         *
         * The strike is on the chip rather than on the title inside it, so it crosses the time as
         * well and one property is set once. `text-decoration` is propagated to in-flow descendants,
         * flex items included, which is what these spans are.
         *
         * **The fill still means what it meant.** A cancelled all-day chip or run is a grey bar,
         * because a bar is how a run reads as one thing across the days it covers; a cancelled timed
         * chip keeps the transparent background its live neighbours have. Washing that one grey as
         * well was the first attempt and it inverted the emphasis: a cancelled 10:00 became the only
         * boxed thing in a cell of plain ones, and the eye went to the meeting that is not happening.
         */
        out.push("line-through decoration-1");
        out.push(
            state.filled
                ? "bg-[color-mix(in_oklch,var(--muted-foreground)_20%,transparent)] text-muted-foreground " +
                      "hover:bg-[color-mix(in_oklch,var(--muted-foreground)_30%,transparent)]"
                : "bg-transparent text-muted-foreground hover:bg-accent"
        );
    } else if (state.filled) {
        /*
         * In the theme's own colour (`--brand`), which is what the rest of the shell draws "this is
         * yours, and it is here" in — the focus ring, a drop target, the unread badge. It was
         * `--primary`, which in this palette is near-black in light and near-white in dark: a
         * calendar of dark bars nobody would call coloured.
         *
         * Deliberately unchanged under the pointer: the fill is what says "all day", and swapping it
         * for the hover colour says the event stopped being one. **Selected**, the fill itself
         * deepens towards the text colour — a ring on a filled bar was a thin grey line that nobody
         * could find, because any ring colour that reads on the fill is a colour the fill nearly is.
         */
        out.push(
            state.selected
                ? "bg-[color-mix(in_oklch,var(--brand)_62%,var(--foreground))] text-brand-foreground " +
                      "hover:bg-[color-mix(in_oklch,var(--brand)_62%,var(--foreground))]"
                : "bg-brand text-brand-foreground hover:bg-brand"
        );
    } else {
        out.push(
            state.selected
                ? "bg-[var(--brand-tint)] text-foreground ring-1 ring-inset ring-brand hover:bg-[var(--brand-tint)]"
                : "bg-transparent text-foreground hover:bg-accent"
        );
    }

    return out.join(" ");
}

/** The time inside a chip. Inherits the colour when the chip is filled, so it reads against it. */
export function chipTimeClass(filled: boolean): string {
    return filled ? "flex-none tabular-nums text-inherit" : "flex-none tabular-nums text-muted-foreground";
}

/** The title inside a chip: whatever room is left, ellipsised. */
export const CHIP_TITLE = "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap";

/**
 * The same two facts, for an appointment drawn **outside a grid**: an embed in a page, a row in a
 * search result, a line in an agenda.
 *
 * Grey and struck through, exactly as the chip is, because somebody who has learned what a
 * struck-through appointment means in their week should not have to learn it a second time in a chat
 * message. What is missing here is the fill — there are no lanes and no all-day band out here to
 * argue with — and what is added, in the templates that use this, is the word: a row has the room to
 * say "Cancelled" and a chip five characters wide has not.
 *
 * The strike goes on the element holding the *title*, and only there. Struck-through dates read as a
 * correction to the date rather than as a meeting that is not happening.
 */
export const CANCELLED_TITLE = "text-muted-foreground line-through decoration-1";
