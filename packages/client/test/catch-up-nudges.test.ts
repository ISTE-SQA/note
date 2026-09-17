import { catchUpNudges } from "@/lib/catch-up-nudges";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

const row = (id: string, parentId: string | null, deletedAt: string | null = null): Container =>
    ({ id, parentId, deletedAt }) as unknown as Container;

describe("catchUpNudges", () => {
    it("nudges every row and removal of a catch-up, which the server sends without nudges", () => {
        expect(
            catchUpNudges({
                rows: [row("m1", "room"), row("m2", "room", "2026-09-17T08:00:00.000Z")],
                removed: ["gone"],
                watermark: 4211
            })
        ).toEqual([
            { containerId: "m1", parentId: "room", change: "updated" },
            { containerId: "m2", parentId: "room", change: "deleted" },
            { containerId: "gone", parentId: null, change: "deleted" }
        ]);
    });

    it("leaves a live row and a first copy alone: the first has its nudge, the second nothing to refresh", () => {
        expect(catchUpNudges({ rows: [row("m1", "room")], removed: [], watermark: 0 })).toEqual([]);
    });
});
