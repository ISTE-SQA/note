import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The one private thing the Office pinch leans on (`src/office/pinch.ts`): the library's scroll
 * viewers read `_pendingZoomAnchor` in `setScale` to zoom about a point rather than the top of the
 * view. A version that stops doing so still zooms, only no longer under the fingers — so it is this
 * test that says so, not a phone.
 */
const dist = fileURLToPath(new URL("../../../../node_modules/@silurus/ooxml/dist/", import.meta.url));

describe("the Office viewers' zoom anchor", () => {
    for (const format of ["pptx", "docx"]) {
        it(`is read by the ${format} viewer's setScale`, () => {
            const bundle = readdirSync(dist).find((name) => new RegExp(`^${format}-[\\w-]+\\.js$`).test(name));
            expect(bundle, `no ${format} chunk in the library's dist`).toBeDefined();
            const source = readFileSync(dist + bundle, "utf8");
            // The scroll viewer's `setScale`, whose first line takes the anchor (the single-page
            // viewer's is `async` and is not this one).
            expect(source).toMatch(/\tsetScale\(e\) \{\n[^\n]*= this\._pendingZoomAnchor[;,]/);
        });
    }
});
