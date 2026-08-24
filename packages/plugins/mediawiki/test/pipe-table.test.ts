import { pipeTable } from "../src/lib/pipe-table.js";
import { describe, expect, it } from "vitest";

/**
 * The reader has to be strict in both directions: it draws the tables the mirror wrote, and it must
 * leave alone every paragraph that merely has a pipe in it — a runbook that says `a | b` is prose.
 */

describe("pipeTable", () => {
    it("reads a header, its alignments and its rows", () => {
        expect(pipeTable("| Stage | Cost |\n| --- | ---: |\n| Collect | 0.4s |")).toEqual({
            header: ["Stage", "Cost"],
            align: [undefined, "right"],
            rows: [["Collect", "0.4s"]]
        });
    });

    it("reads the empty header the mirror writes for a table that opened with data", () => {
        expect(pipeTable("|  |  |\n| --- | --- |\n| a | b |")?.header).toEqual([]);
    });

    it("unescapes a pipe inside a cell without splitting on it", () => {
        expect(pipeTable("| a |\n| --- |\n| x \\| y |")?.rows).toEqual([["x | y"]]);
    });

    it("leaves prose alone, however many pipes it has", () => {
        expect(pipeTable("An escaped table pipe in prose: a | b, and an apostrophe's apostrophe.")).toBeUndefined();
        expect(pipeTable("| a | b |\n| not a delimiter |")).toBeUndefined();
        expect(pipeTable("| a | b |\n| --- |")).toBeUndefined();
    });
});
