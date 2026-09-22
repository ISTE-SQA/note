import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The module keeps one launch's marks, so each test loads a fresh copy of it. */
async function fresh() {
    vi.resetModules();
    const { logger } = await import("@/lib/logger");
    const lines: string[] = [];
    vi.spyOn(logger, "report").mockImplementation((line: string) => void lines.push(line));
    const timeline = await import("@/lib/boot-timeline");
    return { ...timeline, lines };
}

function payload(line: string): Record<string, unknown> {
    expect(line.startsWith("[note:boot] ")).toBe(true);
    return JSON.parse(line.slice("[note:boot] ".length)) as Record<string, unknown>;
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("the launch timeline", () => {
    it("says every step in one line once there is content", async () => {
        const { bootMark, bootFinished, lines } = await fresh();
        bootMark("session", { from: "this machine" });
        bootMark("tree", { roots: 3 });
        expect(lines).toEqual([]);

        bootFinished("content", { type: "document" });

        expect(lines).toHaveLength(1);
        const said = payload(lines[0]!);
        expect(Object.keys(said.marks as object)).toEqual(["session", "tree", "content"]);
        expect(said.details).toMatchObject({ session: { from: "this machine" }, content: { type: "document" } });
        expect(said.incomplete).toBeUndefined();
    });

    it("keeps the first time of a step, and says a later step on its own", async () => {
        const { bootMark, bootFinished, lines } = await fresh();
        bootMark("tree");
        bootFinished("content");
        bootMark("tree");
        bootFinished("content");
        bootMark("socket");

        expect(lines).toHaveLength(2);
        expect(payload(lines[1]!)).toMatchObject({ late: "socket" });
    });

    it("writes the line anyway when nothing ever arrives, and says so", async () => {
        const { bootMark, lines } = await fresh();
        bootMark("session");
        vi.advanceTimersByTime(60_000);

        expect(lines).toHaveLength(1);
        expect(payload(lines[0]!)).toMatchObject({ incomplete: true });
    });
});
