import { beginGroupDrag, endGroupDrag, railAccepts, railItems, railSideAt, type RailDropSide } from "@/state/rail";
import { emptyLayout, type ViewGroup } from "@note/protocol";
import { describe, expect, it, vi } from "vitest";

/**
 * How the rail turns a flat list of view groups into boxes and tiles. The rest of `state/rail.ts` is
 * drag plumbing and a set in local storage; this is the part with a rule in it.
 */

vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => undefined } });

function group(name: string, folder: string | null = null, sortKey = "a0"): ViewGroup {
    const now = new Date().toISOString();
    return {
        id: `id-${name}`,
        name,
        icon: null,
        color: null,
        pinned: false,
        open: true,
        sortKey,
        folder,
        layout: emptyLayout("pane-1"),
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
    };
}

describe("railItems", () => {
    it("leaves groups without a folder as tiles, in order", () => {
        const items = railItems([group("one"), group("two")]);
        expect(items.map((item) => (item.kind === "group" ? item.group.name : item.name))).toEqual(["one", "two"]);
    });

    it("collects a folder's members into one box", () => {
        const items = railItems([group("one", "Work"), group("two"), group("three", "Work")]);
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ kind: "folder", name: "Work" });
        expect(items[0]!.kind === "folder" && items[0]!.members.map((member) => member.name)).toEqual(["one", "three"]);
    });

    it("puts the box where its first member was, so opening one moves nothing else", () => {
        const items = railItems([group("loose"), group("a", "Work"), group("b", "Work")]);
        expect(items.map((item) => item.kind)).toEqual(["group", "folder"]);
    });

    it("keeps two folders apart, in the order their first members appear", () => {
        const items = railItems([group("a", "Second"), group("b", "First"), group("c", "Second"), group("d", "First")]);
        expect(items.map((item) => (item.kind === "folder" ? item.name : item.group.name))).toEqual([
            "Second",
            "First"
        ]);
    });

    it("draws no box around one tile", () => {
        // A folder says "these belong together", and one thing cannot belong with itself. The state is
        // reachable — drag the second of two out — and the survivor must not be left inside a box.
        const items = railItems([group("only", "Work")]);
        expect(items[0]).toMatchObject({ kind: "group" });
        expect(items[0]!.kind === "group" && items[0]!.group.name).toBe("only");
    });

    it("keeps the lone tile where the box was", () => {
        const items = railItems([group("first"), group("only", "Work"), group("last")]);
        expect(items.map((item) => (item.kind === "group" ? item.group.name : item.name))).toEqual([
            "first",
            "only",
            "last"
        ]);
    });
});

/**
 * Where a drop on a tile lands. The rail is a column, so the answer is how far down the tile the
 * pointer is — and the middle, which means "put these two in a folder", has to be hard enough to hit
 * on purpose and easy enough to miss by accident.
 */
describe("railSideAt", () => {
    /** A tile 36 tall whose top is at y=100, and a drag arriving `offset` pixels into it. */
    function at(offset: number, options?: { middle: boolean }): RailDropSide {
        const event = {
            clientY: 100 + offset,
            currentTarget: { getBoundingClientRect: () => ({ top: 100, height: 36 }) }
        } as unknown as DragEvent;
        return railSideAt(event, options);
    }

    it("lands above near the top and below near the bottom", () => {
        expect(at(2)).toBe("before");
        expect(at(34)).toBe("after");
    });

    it("folds when the pointer is on the tile itself", () => {
        expect(at(18)).toBe("on");
    });

    it("gives the edges under a third of the tile each, so folding is the deliberate one", () => {
        expect(at(12)).toBe("on");
        expect(at(24)).toBe("on");
    });

    it("splits a tile inside a folder in half, where there is no folder to make", () => {
        expect(at(17, { middle: false })).toBe("before");
        expect(at(19, { middle: false })).toBe("after");
    });
});

describe("railAccepts", () => {
    /** A `dragstart` needs somewhere to write the payload; nothing here reads it back. */
    function lift(saved: boolean): void {
        const dataTransfer = { effectAllowed: "", setData: () => undefined } as unknown as DataTransfer;
        beginGroupDrag({ dataTransfer } as unknown as DragEvent, { ...group("carried"), pinned: saved });
    }

    it("takes anything when nothing of ours is in the air", () => {
        endGroupDrag();
        expect(railAccepts(true)).toBe(true);
        expect(railAccepts(false)).toBe(true);
    });

    it("keeps a saved workspace in the saved half", () => {
        lift(true);
        expect(railAccepts(true)).toBe(true);
        expect(railAccepts(false)).toBe(false);
        endGroupDrag();
    });

    it("keeps an unsaved one out of it", () => {
        lift(false);
        expect(railAccepts(false)).toBe(true);
        expect(railAccepts(true)).toBe(false);
        endGroupDrag();
    });

    it("forgets which half when the drag ends", () => {
        lift(true);
        endGroupDrag();
        expect(railAccepts(false)).toBe(true);
    });
});
