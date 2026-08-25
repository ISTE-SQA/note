import { hitLocation } from "@/components/search/location";
import { describe, expect, it, vi } from "vitest";

/**
 * Where a search hit is, said only as far as the reader does not already know it (ADR 0064).
 *
 * The arithmetic behind one line of every result row, in all three lists. It is worth a unit test
 * because the whole point of it is that the *same* hit comes out differently in each of them, and
 * "differently" is four subtractions that a screenshot of any one list cannot tell apart from a
 * breadcrumb that happens to be short.
 */

vi.mock("@/state/container-types", () => ({
    // The one thing the real module is asked, and the reason this file mocks rather than seeds: the
    // registry is a fetch, and which types capture a subtree (ADR 0060) is a fact about the plugins
    // installed on somebody's instance.
    capturesSearch: (type: string | undefined) => type === "chat-server"
}));

const path = [
    { id: "root", title: "Home", type: "directory" },
    { id: "work", title: "Work", type: "directory" },
    { id: "server", title: "Rocket.Chat", type: "chat-server" },
    { id: "section", title: "Channels", type: "chat-group" },
    { id: "room", title: "backlog", type: "chat-channel" }
];

describe("the location of a search hit", () => {
    it("says all of it where the reader is standing nowhere", () => {
        // The palette searches everything, so there is nothing it can leave out for being obvious.
        const at = hitLocation({ containerId: "message", path: path.slice(0, 2) });
        expect(at.text).toBe("Home / Work");
        expect(at.here).toBe(false);
    });

    it("drops everything at or above what is being searched", () => {
        const at = hitLocation({ containerId: "message", path }, "server");
        // Not "Rocket.Chat": the panel is attached to it, its name is on the tab, and repeating it on
        // twenty rows spends the row's one muted line on the one fact the reader is certain of.
        expect(at.entries.map((entry) => entry.title)).toEqual(["Channels", "backlog"]);
    });

    it("says nothing at all inside the container that was found", () => {
        const at = hitLocation({ containerId: "room", path }, "room");
        expect(at.entries).toEqual([]);
        expect(at.text).toBe("");
    });

    it("calls a hit on the container being searched a place inside it", () => {
        // Which is what a find-in-view hit is. The row then draws the provider's own name for the
        // position — "Page 4" — or, where there is none, no first line at all.
        const at = hitLocation({ containerId: "doc", path: [] }, "doc");
        expect(at.here).toBe(true);
    });

    it("starts at the application a click would open, not at where that application is filed", () => {
        // ADR 0060: a chat message opens the server. That the mirror sits under "Home / Work" is this
        // instance's housekeeping, and is not where anybody said anything.
        const at = hitLocation({ containerId: "message", path });
        expect(at.entries.map((entry) => entry.title)).toEqual(["Rocket.Chat", "Channels", "backlog"]);
    });

    it("takes whichever of the two cuts is deeper", () => {
        // Searching *inside* the room: the capture is above the scope, and a location that reverted to
        // the capture would put the room's own name back on every row.
        expect(hitLocation({ containerId: "message", path }, "room").text).toBe("");
        // And the other way round — searching a folder above the server leaves the capture in charge.
        expect(hitLocation({ containerId: "message", path }, "root").entries[0]?.title).toBe("Rocket.Chat");
    });

    it("keeps the nearest three and says that it did", () => {
        const deep = [
            { id: "a", title: "One", type: "directory" },
            { id: "b", title: "Two", type: "directory" },
            { id: "c", title: "Three", type: "directory" },
            { id: "d", title: "Four", type: "directory" },
            { id: "e", title: "Five", type: "directory" }
        ];
        // The nearest, not the first: "… / Three / Four / Five" says where something is, and
        // "One / Two / Three / …" says where everything is.
        expect(hitLocation({ containerId: "hit", path: deep }).text).toBe("… / Three / Four / Five");
        // `entries` is not trimmed — a row that knows its own tree picks from all of it.
        expect(hitLocation({ containerId: "hit", path: deep }).entries).toHaveLength(5);
    });

    it("draws a fourth level rather than spending an ellipsis to hide one", () => {
        // What "… / Work calendar / 2026 / August" was: dots standing for the single folder above a
        // calendar that sits at the top of the tree, in the same width the folder's own name needed.
        const four = [
            { id: "a", title: "Home", type: "directory" },
            { id: "b", title: "Work calendar", type: "calendar" },
            { id: "c", title: "2026", type: "calendar-period" },
            { id: "d", title: "August", type: "calendar-period" }
        ];
        expect(hitLocation({ containerId: "hit", path: four }).text).toBe("Home / Work calendar / 2026 / August");
    });

    it("leaves the ancestry alone when the scope is not in it", () => {
        // A hit reached through a link, or one whose ancestry the ACL cut, does not have the scope
        // where a caller would have counted it — and a wrong guess would delete the whole breadcrumb.
        expect(hitLocation({ containerId: "hit", path: path.slice(0, 2) }, "elsewhere").text).toBe("Home / Work");
    });

    it("has nothing to say about a hit with no ancestry", () => {
        expect(hitLocation({ containerId: "hit" }).text).toBe("");
        expect(hitLocation({ containerId: "hit" }).here).toBe(false);
    });
});
