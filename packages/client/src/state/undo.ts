import { logger } from "@/lib/logger";
import { computed, shallowRef, type ComputedRef } from "vue";
import { toast } from "vue-sonner";

/**
 * **Undo lives in this window, and the server holds no state for it.**
 *
 * Not a table, not a cache, not a row per session, nothing keyed by a connection. A window opening,
 * closing, losing its socket in a tunnel or coming back three days later changes nothing anywhere,
 * because nothing on the other side knows this stack exists — so there is no registration to do, no
 * expiry to tune, no reconnection handshake to carry a stack across and no sweep to write for the
 * stacks of windows that never came back.
 *
 * That is the shape the text half already has, and this is deliberately the same: a Loro
 * `UndoManager` records **this peer's** operations and leaves everybody else's alone, and a peer is a
 * window. Making the structural half anything else would have been the inconsistency.
 *
 * ## Why it can be this small
 *
 * Every inverse is a call this window may already make, with data it already had: it drew the row
 * before it changed it, so it holds the previous parent, the previous title, the previous icon; the
 * restore route exists; the move route takes a parent and an index. There is nothing for a server to
 * remember that the window does not already know.
 *
 * ## What it is not
 *
 * Not a history, not an audit trail, and not something anybody else can read. It is a keystroke: a
 * bounded stack of the last few things *you* did, thrown away when the window goes. Losing it can
 * only ever cost somebody an undo.
 */

export interface Reversible {
    /** What was done, in the words a toast would use: `Deleted “Notes”`, `Moved 3 items`. */
    label: string;
    /**
     * The container this is about, for a caller that wants to put the keyboard back on it.
     *
     * **It is what makes pressing Ctrl-Z twice work.** Undoing a rename moves the row — the level is
     * sorted by title — and moving a DOM node blurs whatever was focused inside it, so the second
     * press finds no focused row and the chord is no longer the tree's. Absent for an entry that is
     * not about one container.
     */
    subject?: string;
    /**
     * Why the step about to be taken no longer makes sense, or `undefined` while it still does.
     *
     * Asked of the **window's own replica**, which the sync socket keeps current — so a colleague
     * moving the thing between the gesture and the undo is seen here without asking anybody. A
     * sentence rather than a boolean because the person is about to be told: "That has been moved
     * since" is an answer, and a greyed-out keystroke is not.
     *
     * **It is asked per direction**, which is not a detail: an undo expects to find the world as the
     * gesture left it, and the redo that follows expects to find it as the *undo* left it. One
     * answer for both means every redo is refused by the undo it is undoing.
     */
    changed(action: "undo" | "redo"): string | undefined;
    undo(): Promise<void>;
    redo(): Promise<void>;
}

/**
 * How many gestures back Ctrl-Z reaches.
 *
 * A bound rather than a tuning knob: this is a keystroke, not a history, and an unbounded stack of
 * closures over rows that may since have been purged is a leak with a polite name.
 */
const depth = 50;

/** What happened, most recent last. */
const done = shallowRef<Reversible[]>([]);
/** What was taken back, most recent last. Emptied by any new gesture. */
const undone = shallowRef<Reversible[]>([]);

/**
 * Whether an undo or a redo is running right now.
 *
 * The inverse of a gesture is *the same helpers the gesture used*, so without this every undo would
 * record itself as a new thing that happened — the stack would never shorten and Ctrl-Z would
 * alternate between two states for ever.
 */
let running = false;

/** Whether anything is on the undo stack. An entry on it may still turn out stale when tried; see {@link undo}. */
export const canUndo: ComputedRef<boolean> = computed(() => done.value.length > 0);
/** Whether anything is on the redo stack, with the same caveat as {@link canUndo}. */
export const canRedo: ComputedRef<boolean> = computed(() => undone.value.length > 0);

/** The gesture at the top of the stack, for a menu item that wants to name it. */
export const lastDone: ComputedRef<Reversible | undefined> = computed(() => done.value.at(-1));

/**
 * Remembers how to take back what just happened.
 *
 * Called by the gesture rather than by the thing it acted on, because one gesture is one entry: a
 * delete of eleven marked rows is one `Ctrl-Z`, and {@link asOneGesture} is how that is said.
 */
export function record(entry: Reversible): void {
    if (running) {
        return;
    }
    if (collecting) {
        collecting.push(entry);
        return;
    }
    push(entry);
}

function push(entry: Reversible): void {
    const next = [...done.value, entry];
    // The oldest goes rather than the newest being refused: what somebody is most likely to want back
    // is what they just did.
    done.value = next.length > depth ? next.slice(next.length - depth) : next;
    // Anything that had been taken back is no longer reachable — the branch it belonged to is gone.
    undone.value = [];
}

/** Entries recorded inside the innermost {@link asOneGesture}, or `undefined` outside one. */
let collecting: Reversible[] | undefined;

/**
 * Runs several changes as **one** thing that happened.
 *
 * Deleting a marked selection is eleven calls and one gesture, and a person who presses Ctrl-Z after
 * it means all eleven. Entries recorded inside are collected and pushed as a single reversible whose
 * undo runs them **backwards** — the order matters the moment a selection holds a folder and
 * something inside it, because the child has to come back before the parent can be asked about it.
 */
export async function asOneGesture<T>(
    label: string,
    run: () => Promise<T>,
    options: { offer?: boolean } = {}
): Promise<T> {
    if (collecting) {
        // Already inside one: the outer gesture is the gesture. Nesting a second label would split a
        // thing the person did once into two keystrokes.
        return run();
    }
    const parts: Reversible[] = [];
    collecting = parts;
    try {
        return await run();
    } finally {
        collecting = undefined;
        if (parts.length === 1) {
            push({ ...parts[0]!, label });
        } else if (parts.length > 1) {
            push(compound(label, parts));
        }
        if (options.offer === true && parts.length > 0) {
            offerUndo(label);
        }
    }
}

/**
 * Says what just happened and offers to take it back.
 *
 * **For the gestures that leave nothing to press Ctrl-Z at.** A row dragged into a folder takes the
 * focus with it and a deleted row is not there any more, so the keystroke has no subject; the toast
 * is where the undo lives for those. It is not raised for a rename or a colour, where the thing is
 * still under the pointer and the keystroke reaches it.
 */
export function offerUndo(label: string): void {
    toast(label, {
        action: {
            label: "Undo",
            onClick: () => {
                void take();
            }
        }
    });
}

/** The undo a person asked for by hand: it says why when it cannot, and says what it did. */
export async function take(): Promise<UndoOutcome> {
    const outcome = await undo();
    if (outcome.because !== undefined) {
        toast.error("That cannot be taken back", { description: outcome.because });
    }
    return outcome;
}

/** The redo, with the same manners. */
export async function bringBack(): Promise<UndoOutcome> {
    const outcome = await redo();
    if (outcome.because !== undefined) {
        toast.error("That cannot be put back", { description: outcome.because });
    }
    return outcome;
}

function compound(label: string, parts: readonly Reversible[]): Reversible {
    return {
        label,
        subject: parts[0]?.subject,
        changed: (action) => parts.map((part) => part.changed(action)).find((reason) => reason !== undefined),
        async undo() {
            for (const part of [...parts].reverse()) {
                await part.undo();
            }
        },
        async redo() {
            for (const part of parts) {
                await part.redo();
            }
        }
    };
}

/**
 * Takes back the last thing this window did that can still be taken back.
 *
 * **Walking past a hole is the correctness of it, not tidying.** An entry can be stale — somebody
 * else moved the row, the container was purged, a second window did the same thing first — and
 * stopping dead at the first one would mean a single unreachable gesture blocking every earlier one
 * for the life of the window. So a stale entry is dropped, the reason is carried out, and the one
 * below is tried. The same loop `PageScope.step` already runs for text.
 */
export async function undo(): Promise<UndoOutcome> {
    return step("undo");
}

/** Puts back the last thing {@link undo} took back, walking past stale entries the same way. */
export async function redo(): Promise<UndoOutcome> {
    return step("redo");
}

export interface UndoOutcome {
    /** What was taken back, or put back. Absent when nothing was. */
    entry?: Reversible;
    /** Why the stack could not act, for the person: the last reason a candidate gave, if any. */
    because?: string;
}

async function step(action: "undo" | "redo"): Promise<UndoOutcome> {
    const from = action === "undo" ? done : undone;
    const to = action === "undo" ? undone : done;
    let because: string | undefined;

    while (from.value.length > 0) {
        const entry = from.value[from.value.length - 1]!;
        from.value = from.value.slice(0, -1);

        const reason = entry.changed(action);
        if (reason !== undefined) {
            because = reason;
            continue;
        }
        running = true;
        try {
            await (action === "undo" ? entry.undo() : entry.redo());
        } catch (error) {
            // Reported by whoever made the call — the container helpers all raise their own toast —
            // so this neither re-reports nor puts the entry back: a step that did not happen is not
            // one to offer the other way round.
            logger.warn("could not take back a gesture", entry.label, error);
            return { because: `${entry.label} could not be taken back` };
        } finally {
            running = false;
        }
        to.value = [...to.value, entry];
        return { entry };
    }
    return because === undefined ? {} : { because };
}

/**
 * Throws the stack away. Called when the account changes, because every closure in it is a call about
 * somebody else's containers.
 */
export function forgetUndo(): void {
    done.value = [];
    undone.value = [];
    collecting = undefined;
    running = false;
}
