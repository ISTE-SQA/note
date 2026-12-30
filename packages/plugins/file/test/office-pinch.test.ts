import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The one private thing the Office pinch leans on (`src/office/pinch.ts`): the library's scroll
 * viewers hand `setScale` to a zoom controller, `_zoom`, which reads `pendingAnchor` to zoom about a
 * point rather than the top of the view. A version that stops doing so still zooms, only no longer
 * under the fingers — so it is this test that says so, not a phone.
 */
const dist = fileURLToPath(new URL("../../../../node_modules/@silurus/ooxml/dist/", import.meta.url));

describe("the Office viewers' zoom anchor", () => {
    for (const format of ["pptx", "docx"]) {
        it(`is where the ${format} scroll viewer's setScale goes`, () => {
            const chunks = readdirSync(dist).filter((name) => new RegExp(`^${format}-[\\w-]+\\.js$`).test(name));
            expect(chunks, `no ${format} chunk in the library's dist`).not.toHaveLength(0);
            // The scroll viewer's `setScale` (the single-page viewer's is `async` and is not this one).
            const sources = chunks.map((name) => readFileSync(dist + name, "utf8"));
            expect(sources.some((source) => /\bsetScale\(e\)\s*\{\s*this\._zoom\.setScale\(e\)/.test(source))).toBe(
                true
            );
        });
    }

    it("is read by the zoom controller's setScale", () => {
        const sources = readdirSync(dist)
            .filter((name) => name.endsWith(".js"))
            .map((name) => readFileSync(dist + name, "utf8"));
        // Its first statement takes the anchor and the next clears it. Spacing is open: 0.91 is minified.
        expect(
            sources.some((source) =>
                /\bsetScale\(e\)\s*\{[^;{}]*=\s*this\.pendingAnchor;\s*if\s*\(this\.pendingAnchor\s*=\s*null/.test(
                    source
                )
            )
        ).toBe(true);
    });
});
