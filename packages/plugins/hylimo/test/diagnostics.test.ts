import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { clipDiagnostics } from "../src/lib/language-server.js";

/**
 * The one conversion between HyLiMo's idea of a position and CodeMirror's.
 *
 * A language server says "to the end of the file" by naming a position past the end of it, and the
 * client this plugin uses converts positions without checking. The failure is total and silent: one
 * `RangeError` per publish, no diagnostic ever shown, and nothing in the editor to say why. It is
 * also invisible to every other test here — the picture still draws, because layouting is the other
 * server's job — so it is pinned by the numbers rather than by the symptom.
 */

const doc = Text.of(["classDiagram {", '    Person = class("Person")', "}"]);

function diagnostic(range: { start: { line: number; character: number }; end: { line: number; character: number } }): {
    uri: string;
    diagnostics: { range: typeof range; message: string }[];
} {
    return { uri: "file:///a/0.hyl", diagnostics: [{ range, message: "unexpected end of input" }] };
}

describe("clipping a diagnostic to its document", () => {
    it("brings the end-of-file position HyLiMo sends inside the document", () => {
        const clipped = clipDiagnostics(
            doc,
            diagnostic({ start: { line: 2, character: 0 }, end: { line: 2147483647, character: 2147483647 } })
        );
        expect(clipped.diagnostics[0]!.range.end).toEqual({ line: 2, character: 1 });
        // The line it names is real, which is the whole point: `doc.line(2147483648)` throws.
        expect(() => doc.line(clipped.diagnostics[0]!.range.end.line + 1)).not.toThrow();
    });

    it("clips a character past the end of its line to the end of that line", () => {
        const clipped = clipDiagnostics(
            doc,
            diagnostic({ start: { line: 0, character: 0 }, end: { line: 0, character: 900 } })
        );
        expect(clipped.diagnostics[0]!.range.end).toEqual({ line: 0, character: 14 });
    });

    it("leaves a position that is already inside the document alone", () => {
        const range = { start: { line: 1, character: 4 }, end: { line: 1, character: 10 } };
        expect(clipDiagnostics(doc, diagnostic(range)).diagnostics[0]!.range).toEqual(range);
    });

    it("refuses a negative position rather than passing it on", () => {
        const clipped = clipDiagnostics(
            doc,
            diagnostic({ start: { line: -1, character: -5 }, end: { line: 0, character: 2 } })
        );
        expect(clipped.diagnostics[0]!.range.start).toEqual({ line: 0, character: 0 });
    });

    it("keeps everything else about the notification", () => {
        const clipped = clipDiagnostics(
            doc,
            diagnostic({ start: { line: 0, character: 0 }, end: { line: 2147483647, character: 0 } })
        );
        expect(clipped.uri).toBe("file:///a/0.hyl");
        expect(clipped.diagnostics[0]!.message).toBe("unexpected end of input");
    });
});
