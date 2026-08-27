import { describe, expect, it } from "vitest";
import { DiagramEngine } from "@hylimo/diagram";
import { starters } from "../src/lib/source.js";

/**
 * Every starter, rendered.
 *
 * A starter is the first SyncScript anybody who opens a new diagram will see, and the language has
 * no compiler anywhere else in this repo to catch a snippet that was written from memory. So the
 * real engine renders each one here — the same `DiagramEngine` the language server runs — and the
 * test is that it produces a diagram and no errors of any kind.
 *
 * It is a slow test by this repo's standards (the interpreter loads HyLiMo's whole standard library
 * per render) and worth it: the alternative is a button labelled "Class diagram" that puts a red
 * error in the pane.
 */
describe("the starter diagrams", () => {
    const engine = new DiagramEngine([], 1_000_000);

    for (const starter of starters) {
        it(`renders ${starter.id}`, async () => {
            const result = await engine.render(starter.source, {
                theme: "light",
                primaryColor: "#000000",
                backgroundColor: "#ffffff",
                enableFontSubsetting: false,
                enableExternalFonts: false
            });
            expect(result.errors.lexingErrors).toEqual([]);
            expect(result.errors.parserErrors.map((error) => error.message)).toEqual([]);
            expect(result.errors.interpreterErrors.map((error) => error.message)).toEqual([]);
            expect(result.errors.layoutErrors.map((error) => error.message)).toEqual([]);
            expect(result.layoutedDiagram).toBeDefined();
        }, 60_000);
    }
});
