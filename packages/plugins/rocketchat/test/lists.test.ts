import { matchPeople } from "../src/lib/people.js";
import { drawnIndexOf, windowOf, type Section } from "../src/lib/rooms.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The two long lists that stopped drawing everything: the rail's rooms and the people picker.
 *
 * Both used to be one page of a listing, so a server past the page silently lost rows. They are now
 * read whole and drawn in part, and these are the rules for which part.
 */

function section(group: string, count: number): Section {
    return {
        group,
        title: group,
        icon: "",
        rooms: Array.from({ length: count }, (_, index) => ({
            container: { id: `${group}-${index}` } as unknown as Container,
            info: {} as Section["rooms"][number]["info"]
        }))
    };
}

const open = (): boolean => false;

describe("the rail's window", () => {
    it("draws the first rooms across sections, in order", () => {
        const drawn = windowOf([section("a", 3), section("b", 3)], 4, open);
        expect(drawn.map((entry) => entry.rooms.length)).toEqual([3, 1]);
    });

    it("drops a section the window has run out before", () => {
        expect(windowOf([section("a", 3), section("b", 3)], 3, open)).toHaveLength(1);
    });

    it("spends nothing on a folded section and keeps its heading", () => {
        const drawn = windowOf([section("a", 300), section("b", 3)], 2, (group) => group === "a");
        expect(drawn.map((entry) => [entry.group, entry.rooms.length])).toEqual([
            ["a", 300],
            ["b", 2]
        ]);
    });

    it("finds a room beyond the first window, so selecting it can grow the window to it", () => {
        const sections = [section("a", 150), section("b", 400)];
        expect(drawnIndexOf(sections, "b-350", open)).toBe(500);
        expect(drawnIndexOf(sections, "b-350", (group) => group === "a")).toBe(350);
        expect(drawnIndexOf(sections, "nowhere", open)).toBe(-1);
    });
});

describe("the people picker", () => {
    const people = Array.from({ length: 600 }, (_, index) => ({ username: `user${index}`, name: `Person ${index}` }));

    it("draws at most the cap and counts the rest", () => {
        const { rows, total } = matchPeople(people, "", new Set());
        expect(rows).toHaveLength(50);
        expect(total).toBe(600);
    });

    it("finds somebody past the first page of the folder", () => {
        expect(matchPeople(people, "user599", new Set()).rows.map((person) => person.username)).toEqual(["user599"]);
    });

    it("keeps a chosen person drawn, in place, past the cap", () => {
        const { rows } = matchPeople(people, "", new Set(["user3", "user400"]));
        expect(rows).toHaveLength(51);
        expect(rows[3]!.username).toBe("user3");
        expect(rows.at(-1)!.username).toBe("user400");
    });
});
