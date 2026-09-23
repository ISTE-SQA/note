import { extend, moveBetween, trailLimit, type Move, type Place } from "@/lib/back-trail";
import { describe, expect, it } from "vitest";

/** The moves a phone's back button undoes (`lib/back-trail.ts`, ADR 0214). */

function at(tabId: string | undefined, tabIds: string[], options: { group?: string; container?: string } = {}): Place {
    return { groupId: options.group ?? "g1", tabId, containerId: options.container ?? `c-${tabId}`, tabIds };
}

describe("a move", () => {
    it("is an opening when the tab in front did not exist before", () => {
        const move = moveBetween(at("a", ["a"]), at("b", ["a", "b"]));
        expect(move?.kind).toBe("opened");
        expect(move?.from.tabId).toBe("a");
    });

    it("is a switch when the tab was already open", () => {
        expect(moveBetween(at("a", ["a", "b"]), at("b", ["a", "b"]))?.kind).toBe("switched");
    });

    it("is a switch when the workspace changed, whatever its tabs", () => {
        expect(moveBetween(at("a", ["a"]), at("x", ["x"], { group: "g2" }))?.kind).toBe("switched");
    });

    it("is a replacement when the same tab shows another container", () => {
        const move = moveBetween(at("a", ["a"], { container: "c1" }), at("a", ["a"], { container: "c2" }));
        expect(move?.kind).toBe("replaced");
        expect(move?.from.containerId).toBe("c1");
    });

    it("is nothing when the tab in front was closed", () => {
        expect(moveBetween(at("a", ["a", "b"]), at("b", ["b"]))).toBeUndefined();
    });

    it("is nothing when nothing changed, or while the shell loads", () => {
        expect(moveBetween(at("a", ["a"]), at("a", ["a", "b"]))).toBeUndefined();
        expect(moveBetween(undefined, at("a", ["a"]))).toBeUndefined();
        expect(
            moveBetween({ groupId: undefined, tabId: undefined, containerId: undefined, tabIds: [] }, at("a", ["a"]))
        ).toBeUndefined();
    });

    it("from the start page to a first tab is an opening", () => {
        expect(moveBetween(at(undefined, []), at("a", ["a"]))?.kind).toBe("opened");
    });
});

describe("the trail", () => {
    it("keeps only the newest moves", () => {
        let trail: Move[] = [];
        for (let index = 0; index < trailLimit + 5; index++) {
            trail = extend(trail, { kind: "switched", from: at(`t${index}`, []), to: at(`t${index + 1}`, []) });
        }
        expect(trail).toHaveLength(trailLimit);
        expect(trail.at(-1)?.to.tabId).toBe(`t${trailLimit + 5}`);
    });
});
