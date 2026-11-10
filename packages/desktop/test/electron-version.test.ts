import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * **The installer's Electron is the one `electron-builder.yml` names**, not the one `package.json`
 * installs (2026-11-10).
 *
 * `electronVersion` in the builder config was left at 44.2.0 while `package.json` went to 45.0.0 and
 * then 45.2.2 for the Brotli fix (CVE-2026-111497), and every Windows installer built in between was
 * packaged with 44.2.0 — the app reported it in `note.info()`, and the fix the tree carried had never
 * once been shipped. Two copies of one number drift; this is what notices.
 */
describe("the Electron the installer is built with", () => {
    it("is the one package.json installs", () => {
        const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
            devDependencies?: Record<string, string>;
            dependencies?: Record<string, string>;
        };
        const installed = manifest.devDependencies?.electron ?? manifest.dependencies?.electron;
        const config = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
        const packaged = /^electronVersion:\s*(\S+)\s*$/m.exec(config)?.[1];
        expect(installed).toMatch(/^\d+\.\d+\.\d+$/);
        expect(packaged).toBe(installed);
    });
});
