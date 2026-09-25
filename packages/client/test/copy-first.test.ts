import { copyFirst, forgetWhatTheServerAnswered, letGoOfAnswersAbout } from "@/lib/copy-first";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The rule behind every copy-first read (ADR 0173): the copy answers, the server corrects it, and the
 * re-read that correction provokes is the server's.
 *
 * The loop is the reason this is a module of its own. A plugin's answer to "something changed" is to
 * read again, so a copy that is behind could produce the same difference for ever — which is the one
 * failure a suite has to pin down, because it is invisible until it is a browser spending a
 * connection on the same two requests.
 */

let answers: { copy: string; server: string };
let asked: boolean[];

function read(onUpdate?: (value: string) => void) {
    return copyFirst<string>({
        key: "a-level",
        ask: async (copyFirstRead) => {
            asked.push(copyFirstRead);
            return copyFirstRead ? { value: answers.copy, fromCopy: true } : { value: answers.server, fromCopy: false };
        },
        ...(onUpdate ? { onUpdate } : {}),
        same: (left, right) => left === right
    });
}

/** Lets the background half of a read run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    forgetWhatTheServerAnswered();
    answers = { copy: "what the disk holds", server: "what the platform holds" };
    asked = [];
});

afterEach(() => {
    forgetWhatTheServerAnswered();
    vi.useRealTimers();
});

describe("a read drawn from the copy and corrected by the server", () => {
    it("answers with the copy and hands the server's answer over behind it", async () => {
        const updates: string[] = [];

        // The value is the copy's — the server's arrives through `onUpdate` and never through this
        // promise, however fast it is. (This fake answers in a microtask, so by the line below it may
        // already have; what the test is about is which of the two the caller was *handed*.)
        expect(await read((value) => updates.push(value))).toBe("what the disk holds");
        await settle();

        expect(updates).toEqual(["what the platform holds"]);
        expect(asked).toEqual([true, false]);
    });

    it("says nothing when the two agree, so an unchanged level wakes nobody", async () => {
        answers = { copy: "the same", server: "the same" };
        const onUpdate = vi.fn();

        await read(onUpdate);
        await settle();

        expect(onUpdate).not.toHaveBeenCalled();
    });

    it("is the plain read it always was for a caller that cannot take a second answer", async () => {
        expect(await read()).toBe("what the platform holds");
        await settle();

        expect(asked).toEqual([false]);
    });

    /**
     * The loop, put back: a copy that never catches up, and a caller that re-reads on every update.
     * Without the memory of what the server has just answered this does not terminate.
     */
    it("reads the server, not the copy, when an update sends the caller round again", async () => {
        let rounds = 0;
        const again = async (): Promise<void> => {
            rounds += 1;
            if (rounds > 5) {
                return;
            }
            await read(() => void again());
        };

        await again();
        await settle();
        await settle();

        expect(rounds).toBe(2);
        expect(asked).toEqual([true, false, false]);
    });

    it("leaves the copy's answer standing when the server cannot be reached, and says nothing", async () => {
        const onUpdate = vi.fn();
        const value = await copyFirst<string>({
            key: "unreachable",
            ask: async (copyFirstRead) => {
                if (!copyFirstRead) {
                    throw new Error("the network is not here");
                }
                return { value: "what the disk holds", fromCopy: true };
            },
            onUpdate,
            same: (left, right) => left === right
        });
        await settle();

        expect(value).toBe("what the disk holds");
        expect(onUpdate).not.toHaveBeenCalled();
    });

    it("trusts the copy again once the server's answer has had time to go stale", async () => {
        vi.useFakeTimers();
        await read(() => {});
        await vi.advanceTimersByTimeAsync(1);
        asked = [];

        // Inside the window the server is asked directly; past it the copy gets to answer again.
        await read(() => {});
        expect(asked).toEqual([false]);

        await vi.advanceTimersByTimeAsync(31_000);
        asked = [];
        await read(() => {});
        expect(asked[0]).toBe(true);
    });

    /**
     * Flicking back to a room or folder inside the window used to wait on the network: the server was
     * asked *instead of* the copy. What the server said last is the answer now, and it is asked again
     * behind it.
     */
    it("answers inside the window with what the server said last, without waiting for it", async () => {
        await read(() => {});
        await settle();

        let release: (() => void) | undefined;
        const onUpdate = vi.fn();
        const slow = copyFirst<string>({
            key: "a-level",
            ask: async (copyFirstRead) => {
                asked.push(copyFirstRead);
                await new Promise<void>((resolve) => (release = resolve));
                return { value: "what the platform holds now", fromCopy: false };
            },
            onUpdate,
            same: (left, right) => left === right
        });

        // Answered while the server's half is still in flight.
        expect(await slow).toBe("what the platform holds");
        release?.();
        await settle();
        expect(onUpdate).toHaveBeenCalledWith("what the platform holds now");
    });

    it("holds an answer per question, so another page of the same level is not handed the first", async () => {
        const ask = (question: string) =>
            copyFirst<string>({
                key: "a-level",
                question,
                ask: async (copyFirstRead) => {
                    asked.push(copyFirstRead);
                    return copyFirstRead
                        ? { value: `copy of ${question}`, fromCopy: true }
                        : { value: `server's ${question}`, fromCopy: false };
                },
                onUpdate: () => {},
                same: (left, right) => left === right
            });
        await ask("page one");
        await settle();
        asked = [];

        expect(await ask("page two")).toBe("server's page two");
        expect(asked).toEqual([false]);
        expect(await ask("page one")).toBe("server's page one");
    });

    it("hands each caller its own copy of what is held", async () => {
        const list = () =>
            copyFirst<string[]>({
                key: "a-list",
                ask: async () => ({ value: ["b", "a"], fromCopy: false }),
                onUpdate: () => {},
                same: (left, right) => left.join() === right.join()
            });
        await list();
        (await list()).sort();

        expect(await list()).toEqual(["b", "a"]);
    });

    it("lets go of a held answer once the platform announces a change it predates", async () => {
        await read(() => {});
        await settle();
        answers.server = "what the platform holds since";
        letGoOfAnswersAbout(["a-level"]);
        asked = [];

        // Nothing held any more: inside the window, so the server — and waited for, as before.
        expect(await read(() => {})).toBe("what the platform holds since");
        expect(asked).toEqual([false]);
    });
});
