import { describe, expect, it } from "vitest";

/**
 * The polyfills the viewer depends on, checked on a runtime that needs them.
 *
 * `src/lib/pdf.ts` imports pdf.js's **legacy** build rather than its modern one, because pdf.js 6.2
 * calls `Map.prototype.getOrInsertComputed` — a 2025 addition that Chrome has and the Chromium inside
 * Electron 38 does not. In the desktop app every page therefore failed to rasterise and the reader
 * drew a column of blank white boxes; a browser a few versions behind did the same. The legacy build
 * carries core-js's polyfill for exactly this, and installs it on import.
 *
 * Which is a claim about a dependency, so it is checked against the dependency rather than against a
 * comment: Node has no `getOrInsertComputed` either, so this test runs in an environment with the
 * hole in it and asserts that importing the bundle fills it. An upgrade that quietly stops shipping
 * the polyfill fails here rather than in somebody's window.
 */
describe("the pdf.js build the viewer uses", () => {
    it("brings the methods pdf.js calls to a runtime without them", async () => {
        const missing = typeof (Map.prototype as { getOrInsertComputed?: unknown }).getOrInsertComputed !== "function";
        // A newer Node with the method of its own proves nothing either way, and saying so is more
        // use than a green tick: the assertion below would hold without pdf.js having been imported.
        expect(missing, "this Node already has getOrInsertComputed; the test cannot see the hole").toBe(true);

        await import("pdfjs-dist/legacy/build/pdf.mjs");

        expect(typeof (Map.prototype as { getOrInsertComputed?: unknown }).getOrInsertComputed).toBe("function");
    });
});
