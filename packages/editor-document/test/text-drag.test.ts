// @vitest-environment jsdom
import { isTextDrag } from "../src/editor/text-drag";
import { describe, expect, it } from "vitest";

/**
 * Which drags the text handlers may answer — the predicate the **margin** hangs on.
 *
 * Over the content the question barely matters: the container handler runs first and everything
 * downstream steps aside for a drag already claimed. In the strip beside the text the two handlers
 * are siblings on `.cm-scroller` and whichever is asked first answers, so a predicate that says yes
 * to a container is a container drag drawing a text caret and offering to paste a title. Reported
 * 2026-08-29, of a container held over the empty space to the left of a page.
 */
const drag = (...types: string[]): DragEvent => ({ dataTransfer: { types } }) as unknown as DragEvent;

const CONTAINER = "application/x-note-container";

describe("what counts as a text drag", () => {
    it("is anything carrying plain text — another editor's, another application's", () => {
        expect(isTextDrag(drag("text/plain"))).toBe(true);
        expect(isTextDrag(drag("text/plain", "application/x-note-text-drag"))).toBe(true);
    });

    it("is not a container, which carries text so that other applications can take it", () => {
        expect(isTextDrag(drag("text/plain", CONTAINER))).toBe(false);
        expect(isTextDrag(drag(CONTAINER))).toBe(false);
    });

    it("is not a drag carrying nothing this editor can read", () => {
        expect(isTextDrag(drag("Files"))).toBe(false);
        expect(isTextDrag({ dataTransfer: null } as unknown as DragEvent)).toBe(false);
    });
});
