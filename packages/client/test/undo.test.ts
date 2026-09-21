import {
    asOneGesture,
    canRedo,
    canUndo,
    forgetUndo,
    lastDone,
    record,
    redo,
    undo,
    type Reversible
} from "@/state/undo";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The window's own undo stack (`state/undo.ts`).
 *
 * Everything here is about the two properties that make it safe to put a keystroke on: **one gesture
 * is one entry**, and **an entry that can no longer be taken back is walked past rather than stopping
 * the stack dead**. Nothing in this file touches a server, because nothing in the module does.
 */

const toasted: { message: string; action?: string }[] = [];

vi.mock("vue-sonner", () => {
    const toast = Object.assign(
        (message: string, options?: { action?: { label: string } }) => {
            toasted.push({ message, action: options?.action?.label });
        },
        {
            error: (message: string) => toasted.push({ message }),
            success: (message: string) => toasted.push({ message }),
            info: (message: string) => toasted.push({ message })
        }
    );
    return { toast };
});

/** A step that always works, recording what it was asked to do. */
function step(label: string, log: string[], options: { changed?: string } = {}): Reversible {
    return {
        label,
        changed: () => options.changed,
        undo: async () => {
            log.push(`undo ${label}`);
        },
        redo: async () => {
            log.push(`redo ${label}`);
        }
    };
}

beforeEach(() => {
    forgetUndo();
    toasted.length = 0;
});

describe("the undo stack", () => {
    it("takes back the most recent thing first", async () => {
        const log: string[] = [];
        record(step("one", log));
        record(step("two", log));

        expect(canUndo.value).toBe(true);
        expect(lastDone.value?.label).toBe("two");
        expect((await undo()).entry?.label).toBe("two");
        expect((await undo()).entry?.label).toBe("one");
        expect(log).toEqual(["undo two", "undo one"]);
        expect(canUndo.value).toBe(false);
    });

    it("puts back what it took, and forgets that once something else happens", async () => {
        const log: string[] = [];
        record(step("one", log));
        await undo();

        expect(canRedo.value).toBe(true);
        expect((await redo()).entry?.label).toBe("one");
        expect(log).toEqual(["undo one", "redo one"]);

        await undo();
        record(step("two", log));
        // The branch the undone entry belonged to is gone: a redo now would be putting back something
        // that no longer follows from what is on screen.
        expect(canRedo.value).toBe(false);
    });

    /**
     * The correctness of the loop, not tidying. An entry can be stale — somebody else moved the row,
     * a second window did the same thing first — and stopping at the first one would let a single
     * unreachable gesture block every earlier one for the life of the window.
     */
    it("walks past what can no longer be taken back, and says why", async () => {
        const log: string[] = [];
        record(step("reachable", log));
        record(step("stale", log, { changed: "It has been moved since" }));

        const outcome = await undo();
        expect(outcome.entry?.label).toBe("reachable");
        expect(log).toEqual(["undo reachable"]);

        const empty = await undo();
        expect(empty.entry).toBeUndefined();
        expect(empty.because).toBeUndefined();
    });

    it("carries out the reason when nothing at all can be taken back", async () => {
        record(step("stale", [], { changed: "It is back in the tree already" }));
        const outcome = await undo();
        expect(outcome.entry).toBeUndefined();
        expect(outcome.because).toBe("It is back in the tree already");
        expect(canUndo.value).toBe(false);
    });

    /** A step that did not happen is not one to offer back the other way round. */
    it("does not put a failed undo on the redo stack", async () => {
        record({
            label: "breaks",
            changed: () => undefined,
            undo: () => Promise.reject(new Error("refused")),
            redo: () => Promise.resolve()
        });

        const outcome = await undo();
        expect(outcome.entry).toBeUndefined();
        expect(outcome.because).toContain("breaks");
        expect(canRedo.value).toBe(false);
        expect(canUndo.value).toBe(false);
    });

    /**
     * **An undo and the redo that follows it are not asking the same question.** An undo expects to
     * find the world as the gesture left it; the redo expects to find it as the *undo* left it. One
     * answer for both means every redo is refused by the undo it is undoing — measured in a browser
     * on 2026-09-21, where Ctrl-Z put the old name back and Ctrl-Shift-Z then did nothing at all.
     */
    it("asks a different question of an undo and of the redo that follows it", async () => {
        let title = "after";
        record({
            label: "Renamed",
            changed: (action) => (title === (action === "undo" ? "after" : "before") ? undefined : "changed since"),
            undo: async () => {
                title = "before";
            },
            redo: async () => {
                title = "after";
            }
        });

        expect((await undo()).entry?.label).toBe("Renamed");
        expect(title).toBe("before");
        expect((await redo()).entry?.label).toBe("Renamed");
        expect(title).toBe("after");
    });

    /**
     * Without this the stack would never shorten: the inverse of a gesture is the same helper the
     * gesture used, so every undo would record itself as a new thing that happened and Ctrl-Z would
     * alternate between two states for ever.
     */
    it("ignores anything recorded while it is undoing", async () => {
        const log: string[] = [];
        record({
            label: "records while undoing",
            changed: () => undefined,
            undo: async () => {
                record(step("from inside", log));
            },
            redo: async () => undefined
        });

        await undo();
        expect(canUndo.value).toBe(false);
    });

    it("keeps only the last few gestures", async () => {
        const log: string[] = [];
        for (let index = 0; index < 60; index += 1) {
            record(step(`step ${index}`, log));
        }
        // The oldest go rather than the newest being refused: what somebody wants back is what they
        // just did.
        let taken = 0;
        while ((await undo()).entry) {
            taken += 1;
        }
        expect(taken).toBe(50);
        expect(log[0]).toBe("undo step 59");
        expect(log.at(-1)).toBe("undo step 10");
    });
});

describe("one gesture", () => {
    it("collects several changes into one entry, undone backwards", async () => {
        const log: string[] = [];
        await asOneGesture("Deleted 3 items", async () => {
            record(step("first", log));
            record(step("second", log));
            record(step("third", log));
        });

        expect(lastDone.value?.label).toBe("Deleted 3 items");
        expect((await undo()).entry?.label).toBe("Deleted 3 items");
        // Backwards, because a selection routinely holds a folder and something inside it: the child
        // has to come back before the parent can be asked about it.
        expect(log).toEqual(["undo third", "undo second", "undo first"]);
        expect(canUndo.value).toBe(false);

        await redo();
        expect(log.slice(3)).toEqual(["redo first", "redo second", "redo third"]);
    });

    it("gives a single change the gesture's own name", async () => {
        await asOneGesture("Deleted “Notes”", async () => {
            record(step("one", []));
        });
        expect(lastDone.value?.label).toBe("Deleted “Notes”");
    });

    it("records nothing when nothing happened, and offers nothing either", async () => {
        await asOneGesture("Deleted 0 items", async () => undefined, { offer: true });
        expect(canUndo.value).toBe(false);
        expect(toasted).toEqual([]);
    });

    it("offers the undo in a toast for a gesture that leaves nothing to press a key at", async () => {
        await asOneGesture("Moved “Notes”", async () => record(step("one", [])), { offer: true });
        expect(toasted).toEqual([{ message: "Moved “Notes”", action: "Undo" }]);
    });

    it("stays one gesture when one is nested inside another", async () => {
        const log: string[] = [];
        await asOneGesture("outer", async () => {
            await asOneGesture("inner", async () => {
                record(step("one", log));
            });
            record(step("two", log));
        });
        expect(lastDone.value?.label).toBe("outer");
        await undo();
        expect(log).toEqual(["undo two", "undo one"]);
    });
});
