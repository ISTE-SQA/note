import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { absorb, drawnFrom, extend, MOUNTED_MAX, transcriptRows, type Stored } from "../src/lib/window.js";

/**
 * ADR 0179. The window is the virtualisation: what the reader can see is what is mounted, and paging
 * one way drops rows off the other end. These are the rules that keeps it bounded and in order.
 */

function row(id: string, at: string, extra: Partial<Stored["info"]> = {}): Stored {
    return {
        container: { id, type: "rocketchat-message", title: id } as Container,
        info: {
            messageId: id,
            at,
            authorId: "u1",
            authorName: "Anna",
            username: "anna",
            hasFile: false,
            hasText: true,
            threadId: "",
            replyCount: 0,
            reactions: [],
            editedAt: "",
            viaSearch: false,
            blocks: [],
            pictures: [],
            lead: "",
            ...extra
        }
    };
}

function run(count: number, from = 0): Stored[] {
    return Array.from({ length: count }, (_unused, index) =>
        row(`m${from + index}`, new Date(Date.UTC(2026, 0, 1, 0, from + index)).toISOString())
    );
}

describe("extending the window", () => {
    it("puts an older page in front and a newer page behind", () => {
        const current = run(3, 10);
        expect(extend(current, run(2, 8), "older").rows.map((entry) => entry.container.id)).toEqual([
            "m8",
            "m9",
            "m10",
            "m11",
            "m12"
        ]);
        expect(extend(current, run(2, 13), "newer").rows.map((entry) => entry.container.id)).toEqual([
            "m10",
            "m11",
            "m12",
            "m13",
            "m14"
        ]);
    });

    it("drops the newest rows when paging up, and says that it did", () => {
        const current = run(MOUNTED_MAX, 100);
        const older = extend(current, run(20, 80), "older");

        expect(older.rows).toHaveLength(MOUNTED_MAX);
        expect(older.trimmed).toBe(true);
        // The end being read from is the end being kept: the twenty older rows are in, and the twenty
        // newest are gone.
        expect(older.rows[0]!.container.id).toBe("m80");
        expect(older.rows.at(-1)!.container.id).toBe(`m${100 + MOUNTED_MAX - 21}`);
    });

    it("drops the oldest rows when paging down", () => {
        const current = run(MOUNTED_MAX, 100);
        const newer = extend(current, run(20, 100 + MOUNTED_MAX), "newer");

        expect(newer.rows).toHaveLength(MOUNTED_MAX);
        expect(newer.trimmed).toBe(true);
        expect(newer.rows.at(-1)!.container.id).toBe(`m${100 + MOUNTED_MAX + 19}`);
    });

    it("says nothing was trimmed when the window still fits", () => {
        expect(extend(run(3), run(2, 5), "newer").trimmed).toBe(false);
    });

    it("takes a page that overlaps what is already there without repeating it", () => {
        // A page boundary and a message arriving over the socket race each other routinely.
        const current = run(3, 10);
        const overlapping = extend(current, run(3, 12), "newer");
        expect(overlapping.rows.map((entry) => entry.container.id)).toEqual(["m10", "m11", "m12", "m13", "m14"]);
    });
});

describe("absorbing a message that has just arrived", () => {
    it("appends it", () => {
        const rows = absorb(run(2, 1), row("m3", "2026-01-01T00:03:00.000Z"));
        expect(rows.map((entry) => entry.container.id)).toEqual(["m1", "m2", "m3"]);
    });

    it("replaces one that is already in the window rather than adding it twice", () => {
        // An edit and a reaction both arrive as the same container change.
        const edited = row("m2", "2026-01-01T00:02:00.000Z", { editedAt: "2026-01-01T00:09:00.000Z" });
        const rows = absorb(run(3, 1), edited);
        expect(rows).toHaveLength(3);
        expect(rows[1]!.info.editedAt).toBe("2026-01-01T00:09:00.000Z");
    });

    it("puts one that arrives out of order where it belongs", () => {
        const rows = absorb(run(3, 10), row("late", "2026-01-01T00:10:30.000Z"));
        expect(rows.map((entry) => entry.container.id)).toEqual(["m10", "late", "m11", "m12"]);
    });

    it("stays inside the bound", () => {
        const rows = absorb(run(MOUNTED_MAX, 1), row("newest", "2030-01-01T00:00:00.000Z"));
        expect(rows).toHaveLength(MOUNTED_MAX);
        expect(rows.at(-1)!.container.id).toBe("newest");
        // The oldest went, because the arrival is at the newest end.
        expect(rows[0]!.container.id).toBe("m2");
    });
});

describe("what the transcript draws", () => {
    it("leaves out thread replies and messages filed by a search", () => {
        const rows = [
            row("m1", "2026-01-01T00:01:00.000Z"),
            row("reply", "2026-01-01T00:02:00.000Z", { threadId: "m1" }),
            row("hit", "2023-01-01T00:00:00.000Z", { viaSearch: true }),
            row("m2", "2026-01-01T00:03:00.000Z")
        ];
        expect(transcriptRows(rows).map((entry) => entry.container.id)).toEqual(["m1", "m2"]);
    });
});

describe("drawing a page from its newest end", () => {
    const page = run(50);

    it("starts that many messages back from the newest", () => {
        expect(drawnFrom(page, 15)).toBe("m35");
    });

    it("draws the next few above what is drawn", () => {
        expect(drawnFrom(page, 10, "m35")).toBe("m25");
    });

    it("is all of it once that reaches the oldest", () => {
        expect(drawnFrom(page, 10, "m5")).toBeUndefined();
        expect(drawnFrom(page, 10, "m10")).toBeUndefined();
        expect(drawnFrom(run(12), 15)).toBeUndefined();
        expect(drawnFrom(run(12), 12)).toBeUndefined();
    });

    it("is all of it when the top drawn has left the window", () => {
        // Deleted or trimmed: what is drawn is unknown, and hiding a row somebody is reading is worse
        // than drawing a few too many.
        expect(drawnFrom(page, 10, "gone")).toBeUndefined();
    });
});
