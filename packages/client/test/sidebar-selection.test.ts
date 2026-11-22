import {
    anchorAt,
    clearMarks,
    isMarked,
    isOneOfSeveral,
    markRange,
    markedCount,
    markedIds,
    publishRows,
    toggleMark
} from "@/components/sidebar/selection";
import { select } from "@/state/containers";
import { containersById } from "@/state/containers/cache";
import type { Container } from "@note/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The set of rows a person marks by hand in the sidebar — Ctrl-click to add one, Shift-click for a
 * run (§6.2).
 *
 * It has state across gestures and that is the whole of what can go wrong with it: which row the next
 * Shift-click measures from, whether a second Shift-click grows the same run or leaves the first one
 * behind, and what happens to a set built in one section when a click lands in another. The browser
 * proves the wiring; this proves the machine.
 */

// The store reaches the shell through these, and each reaches the DOM on import. The tests run in the
// `node` environment (see `vitest.config.ts`), so they are stood in for rather than loaded — the same
// three `containers.test.ts` stands in for, for the same reason.
vi.mock("@/state/auth", () => ({
    api: { listChildren: async () => ({ items: [], nextCursor: null }) },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {}, state: { value: "open" } } }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

/** A container in the store, so the sieve in `markedIds` can find it. */
function seed(...ids: string[]): void {
    for (const id of ids) {
        containersById.set(id, { id, title: id, type: "document" } as unknown as Container);
    }
}

beforeEach(() => {
    clearMarks();
    containersById.clear();
    publishRows("tree", []);
    publishRows("favourites", []);
    publishRows("shared", []);
    // Nothing in the panes, so the watcher that drops the marks when the selection moves on its own
    // is not what the assertions below are measuring.
    select("");
});

describe("marking rows", () => {
    beforeEach(() => {
        seed("a", "b", "c", "d", "e");
        publishRows("tree", ["a", "b", "c", "d", "e"]);
    });

    it("makes a plain click a selection of one, so the next Ctrl-click has something to add to", () => {
        anchorAt("tree", "b");
        expect(markedIds.value).toEqual(["b"]);
        // One is not a multiple: a drag and a delete still mean what they mean for that row alone.
        expect(isOneOfSeveral("b")).toBe(false);

        toggleMark("tree", "d");
        expect(markedIds.value).toEqual(["b", "d"]);
        expect(isOneOfSeveral("b")).toBe(true);
    });

    it("takes a row back out on a second Ctrl-click", () => {
        anchorAt("tree", "a");
        toggleMark("tree", "c");
        toggleMark("tree", "c");
        expect(markedIds.value).toEqual(["a"]);
    });

    it("marks the run between the anchor and a Shift-click, in either direction", () => {
        anchorAt("tree", "d");
        markRange("tree", "b");
        expect(markedIds.value).toEqual(["b", "c", "d"]);
    });

    it("adjusts the same run on a second Shift-click rather than adding a second one", () => {
        anchorAt("tree", "a");
        markRange("tree", "d");
        expect(markedIds.value).toEqual(["a", "b", "c", "d"]);
        // The anchor has not moved, so this is the same range redrawn shorter — not "a..d plus a..b".
        markRange("tree", "b");
        expect(markedIds.value).toEqual(["a", "b"]);
    });

    it("measures the next range from the last Ctrl-click", () => {
        anchorAt("tree", "a");
        toggleMark("tree", "c");
        markRange("tree", "e");
        expect(markedIds.value).toEqual(["c", "d", "e"]);
    });

    it("returns the marks in the order the sidebar draws them, not the order they were clicked", () => {
        anchorAt("tree", "e");
        toggleMark("tree", "b");
        toggleMark("tree", "d");
        expect(markedIds.value).toEqual(["b", "d", "e"]);
    });

    it("forgets a marked container that has gone away", () => {
        anchorAt("tree", "a");
        toggleMark("tree", "c");
        containersById.delete("c");
        expect(markedIds.value).toEqual(["a"]);
        expect(markedCount.value).toBe(1);
    });
});

describe("the sections are three lists", () => {
    beforeEach(() => {
        seed("a", "b", "c", "x", "y", "z");
        publishRows("tree", ["a", "b", "c"]);
        publishRows("favourites", ["x", "y", "z"]);
    });

    it("does not draw a range across two of them", () => {
        anchorAt("tree", "a");
        // No order contains both `a` and `z`, so there is no run to draw: the click marks its own row
        // and becomes the anchor, so the next Shift-click within that section works.
        markRange("favourites", "z");
        expect(markedIds.value).toEqual(["z"]);

        markRange("favourites", "x");
        expect(markedIds.value).toEqual(["x", "y", "z"]);
    });

    it("keeps marks made in two sections, which is what dragging them together needs", () => {
        anchorAt("tree", "b");
        toggleMark("favourites", "y");
        expect(isMarked("b")).toBe(true);
        expect(isMarked("y")).toBe(true);
        expect(markedCount.value).toBe(2);
    });
});

describe("what clears the marks", () => {
    beforeEach(() => {
        seed("a", "b", "c");
        publishRows("tree", ["a", "b", "c"]);
    });

    it("drops them when the panes move to something that is not marked", async () => {
        anchorAt("tree", "a");
        toggleMark("tree", "b");
        expect(markedCount.value).toBe(2);

        select("c");
        await Promise.resolve();
        expect(markedIds.value).toEqual([]);
    });

    it("leaves them alone when the panes land on a row that is already marked", async () => {
        // Which is what a click in the tree looks like from here: the row is marked, and *then* what
        // it names is opened.
        anchorAt("tree", "a");
        toggleMark("tree", "b");
        select("b");
        await Promise.resolve();
        expect(markedIds.value).toEqual(["a", "b"]);
    });

    it("stops answering for a section that is no longer drawn", () => {
        anchorAt("tree", "a");
        markRange("tree", "c");
        expect(markedCount.value).toBe(3);

        publishRows("tree", []);
        expect(markedIds.value).toEqual([]);
    });
});
