import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The Windows build's Dockerfile lists every workspace, and a missing one is invisible until it is not.
 *
 * `infra/docker/Dockerfile.desktop` copies each workspace's `package.json` before `npm ci`, one line
 * per package, so that the dependency layer survives a source edit. The cost of that layout is that
 * adding a workspace silently breaks the image: `npm ci` installs what it can see, and a package
 * whose manifest never arrived simply has no dependencies in the tree.
 *
 * **The failure names the wrong thing.** On 2026-08-30 four workspaces were missing — `search-sql`
 * and the chat, hylimo and workflow plugins — and the build died with
 * `Rolldown failed to resolve import "@hylimo/language-server" from src/lib/server-worker.ts`, which
 * reads as a broken import in a plugin nobody had touched. The Windows installer had not built since
 * whichever of those was added first, and nothing said so, because the desktop image is not part of
 * `npm run check` (it takes minutes and needs several gigabytes of Wine).
 *
 * So this is the cheap half of that gate: not "does the image build", which cannot be asked here, but
 * "does it still know about every package", which is the one way it has actually gone wrong.
 */
const root = fileURLToPath(new URL("../../..", import.meta.url));

function workspaces(): string[] {
    const packages = readdirSync(new URL("../../", import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "plugins")
        .map((entry) => `packages/${entry.name}`);
    const plugins = readdirSync(new URL("../../plugins", import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/plugins/${entry.name}`);
    return [...packages, ...plugins].sort();
}

describe("the desktop build image", () => {
    it("copies a package.json for every workspace", () => {
        const dockerfile = readFileSync(`${root}infra/docker/Dockerfile.desktop`, "utf8");
        const copied = new Set(
            [...dockerfile.matchAll(/^COPY (packages\/[\w-]+(?:\/[\w-]+)?)\/package\.json/gm)].map((match) => match[1]!)
        );
        const missing = workspaces().filter((workspace) => !copied.has(workspace));
        expect(missing, `add a COPY line to infra/docker/Dockerfile.desktop for: ${missing.join(", ")}`).toEqual([]);
    });
});
