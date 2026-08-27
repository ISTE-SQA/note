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

    /**
     * Every UML diagram HyLiMo documents, and this list is the assertion.
     *
     * The offer is the only place in the product that says what a diagram can *be* — nothing else
     * enumerates them — so a type that upstream gains and this list does not is a feature that ships
     * and is never found. Checked as a set rather than in order, because the order on the card is a
     * matter of taste and the coverage is not.
     */
    it("offers every diagram type HyLiMo documents, and a blank one", () => {
        expect(new Set(starters.map((starter) => starter.id))).toEqual(
            new Set(["class", "sequence", "component", "usecase", "activity", "deployment", "blank"])
        );
    });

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
