import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * What an installer was built knowing about its instance (ADR 0101).
 *
 * The module caches, and deliberately — it is read once at startup — so each case here imports a
 * fresh copy with a cache-busting query rather than reaching into its state. What is being checked is
 * the half that has to be defensive: this file is written by a build script, which is exactly the
 * kind of input that is correct until the day somebody edits it by hand, and a bad value would be a
 * first-run page prefilled with something that cannot be connected to.
 */

const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

/** A copy of the module with `contents` (or nothing) written beside it, as `package.mjs` would. */
async function defaultsFrom(contents: string | undefined): Promise<{ url?: string }> {
    const dir = mkdtempSync(join(tmpdir(), "note-build-defaults-"));
    dirs.push(dir);
    mkdirSync(join(dir, "dist"), { recursive: true });
    if (contents !== undefined) {
        writeFileSync(join(dir, "dist", "build-defaults.json"), contents);
    }
    // The compiled module, copied to sit beside the file it reads — which is the arrangement in the
    // asar and the one thing this module's `import.meta.url` lookup depends on.
    const source = new URL("../dist/build-defaults.js", import.meta.url);
    const { readFileSync } = await import("node:fs");
    const copy = join(dir, "dist", "build-defaults.js");
    // Without the sourcemap comment: it points at a file that was not copied, and Vite reports the
    // miss loudly enough to bury the test output.
    writeFileSync(copy, readFileSync(source, "utf8").replace(/\n\/\/# sourceMappingURL=.*$/, "\n"));
    const module = (await import(pathToFileURL(copy).href)) as {
        buildDefaults(): { url?: string };
    };
    return module.buildDefaults();
}

describe("what the build baked in", () => {
    it("reads an address", async () => {
        expect(await defaultsFrom(JSON.stringify({ url: "https://note.example.org" }))).toEqual({
            url: "https://note.example.org"
        });
    });

    // Written by installers built while the app carried a VPN (ADR 0048); read past, not acted on.
    it("ignores the retired VPN flag", async () => {
        expect(await defaultsFrom(JSON.stringify({ url: "https://note.example.org", vpnRequired: true }))).toEqual({
            url: "https://note.example.org"
        });
    });

    /*
     * A checkout, and every `npm run dev`. The first-run page has always asked; nothing here may turn
     * that into a startup that fails.
     */
    it("is empty when there is no file at all", async () => {
        expect(await defaultsFrom(undefined)).toEqual({});
    });

    it("is empty rather than throwing on a file that is not JSON", async () => {
        expect(await defaultsFrom("not json {")).toEqual({});
    });

    /*
     * `{}` is what a build with no `--server` writes, and it must read back as "ask" rather than as a
     * field prefilled with an empty string — which would be a Connect button that refuses with
     * "Enter the address of your Note server" and no visible reason.
     */
    it("ignores an empty address", async () => {
        expect(await defaultsFrom(JSON.stringify({ url: "   " }))).toEqual({});
        expect(await defaultsFrom("{}")).toEqual({});
    });
});
