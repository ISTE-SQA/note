import { describe, expect, it } from "vitest";
import { asFarAsItIsWritten } from "../src/lib/streaming-markdown.js";

/**
 * An answer is rendered as it arrives, so every construct in it is rendered half-written too.
 *
 * The reported failure was a workflow the agent had just made: the answer showed the whole pipeline
 * as a full-width card while it streamed, and the same answer showed the chip the sentence asked for
 * after a reload. The moment in between is `!embed[019ff…]` — a valid embed with no options, which
 * means the container itself.
 */
const id = "01a04e80-6675-7d95-ae73-0bd2ccc6d452";

describe("what of a streaming answer is finished", () => {
    it("holds back an embed whose options have not arrived", () => {
        expect(asFarAsItIsWritten(`Created it: !embed[${id}]`)).toBe("Created it: ");
    });

    it("holds it back at every stage of being typed", () => {
        for (const tail of ["!embed", "!embed[", `!embed[${id.slice(0, 12)}`, `!embed[${id}]{mode=li`]) {
            expect(asFarAsItIsWritten(`Created it: ${tail}`)).toBe("Created it: ");
        }
    });

    it("renders a reference the moment it is whole", () => {
        const said = `Created it: !embed[${id}]{mode=link}`;
        expect(asFarAsItIsWritten(said)).toBe(said);
    });

    it("leaves an embed alone once the answer has gone past it", () => {
        const said = `Created it: !embed[${id}]{mode=embed}\n\nIt has three steps:`;
        expect(asFarAsItIsWritten(said)).toBe(said);
    });

    it("touches nothing else", () => {
        const said = "Done. It has three steps, and the graph validated with nothing missing.";
        expect(asFarAsItIsWritten(said)).toBe(said);
    });
});
