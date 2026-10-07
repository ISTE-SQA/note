import { matchTitle, scoreCandidates, splitPath, type QuickPickCandidate } from "@/lib/quick-pick";
import { describe, expect, test } from "vitest";

describe("matching a title", () => {
    test("ranks the five kinds of match in the order a person would", () => {
        const of = (title: string) => matchTitle("notes", title)?.score ?? 0;
        expect(of("notes")).toBeGreaterThan(of("notes of a meeting"));
        expect(of("notes of a meeting")).toBeGreaterThan(of("design notes"));
        expect(of("design notes")).toBeGreaterThan(of("designnotes"));
        expect(of("designnotes")).toBeGreaterThan(of("no tests"));
    });

    test("finds the letters in order, and charges for the gaps", () => {
        expect(matchTitle("dsn", "Design notes")).toBeDefined();
        expect(matchTitle("dsn", "Design notes")!.score).toBeLessThan(matchTitle("des", "Design notes")!.score);
        expect(matchTitle("zzz", "Design notes")).toBeUndefined();
    });

    test("underlines what matched, merging runs", () => {
        expect(matchTitle("des", "Design notes")!.ranges).toEqual([[0, 3]]);
        expect(matchTitle("notes", "Design notes")!.ranges).toEqual([[7, 12]]);
        // d-e-s from "Design" is one run; the n comes from "notes".
        expect(matchTitle("dsn", "Design notes")!.ranges.length).toBeGreaterThan(1);
    });

    test("an empty query matches everything, and underlines nothing", () => {
        expect(matchTitle("", "Design notes")).toEqual({ score: 0, ranges: [] });
    });
});

describe("ordering candidates", () => {
    const candidate = (id: string, title: string, origin: QuickPickCandidate["origin"]): QuickPickCandidate => ({
        id,
        title,
        origin
    });

    test("prefers the folder being looked at over a slightly better match elsewhere", () => {
        const ordered = scoreCandidates(
            [candidate("far", "Notes archive", "elsewhere"), candidate("near", "Meeting notes", "here")],
            "notes"
        );
        // "Notes archive" matches from the front and "Meeting notes" only at a word, but one of them
        // is in the folder the person is standing in.
        expect(ordered.map((entry) => entry.candidate.id)).toEqual(["near", "far"]);
    });

    test("but never buries an exact title match", () => {
        const ordered = scoreCandidates(
            [candidate("near", "Notes on the notes", "here"), candidate("far", "Notes", "elsewhere")],
            "notes"
        );
        expect(ordered[0].candidate.id).toBe("far");
    });

    test("keeps the three places apart when the words match equally well", () => {
        const ordered = scoreCandidates(
            [candidate("c", "Notes", "elsewhere"), candidate("a", "Notes", "here"), candidate("b", "Notes", "below")],
            "notes"
        );
        expect(ordered.map((entry) => entry.candidate.id)).toEqual(["a", "b", "c"]);
    });

    test("drops what the query rules out, and keeps a body match that the title does not explain", () => {
        const ordered = scoreCandidates(
            [
                { ...candidate("body", "Quarterly figures", "elsewhere"), matchedBody: true },
                candidate("nothing", "Quarterly figures", "here")
            ],
            "okapi"
        );
        expect(ordered.map((entry) => entry.candidate.id)).toEqual(["body"]);
        expect(ordered[0].ranges).toEqual([]);
    });

    test("an empty query orders by place, then as given — the tree's order", () => {
        const ordered = scoreCandidates(
            [
                { ...candidate("old", "A", "here"), updatedAt: "2026-01-01T00:00:00.000Z" },
                { ...candidate("new", "B", "here"), updatedAt: "2026-08-01T00:00:00.000Z" },
                { ...candidate("far", "C", "elsewhere"), updatedAt: "2026-12-01T00:00:00.000Z" }
            ],
            ""
        );
        expect(ordered.map((entry) => entry.candidate.id)).toEqual(["old", "new", "far"]);
    });
});

describe("a typed path", () => {
    test("is navigation up to the last slash, and a search after it", () => {
        expect(splitPath("projects/notes/spec")).toEqual({ segments: ["projects", "notes"], query: "spec" });
        expect(splitPath("spec")).toEqual({ segments: [], query: "spec" });
        expect(splitPath("projects/")).toEqual({ segments: ["projects"], query: "" });
        expect(splitPath("")).toEqual({ segments: [], query: "" });
    });
});
