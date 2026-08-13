import { railItems } from "@/state/rail";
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
        const items = railItems([group("a", "Second"), group("b", "First"), group("c", "Second")]);
        expect(items.map((item) => (item.kind === "folder" ? item.name : item.group.name))).toEqual([
            "Second",
            "First"
        ]);
    });

    it("treats a folder with one member as a folder", () => {
        // It is how a folder is left after everything else has been dragged out, and it must still be
        // openable — otherwise the last member is stranded inside a box that no longer draws.
        const items = railItems([group("only", "Work")]);
        expect(items[0]).toMatchObject({ kind: "folder", name: "Work" });
    });
});
