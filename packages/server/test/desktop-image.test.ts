import { existsSync, readFileSync, readdirSync } from "node:fs";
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
 *
 * `infra/docker/Dockerfile` is checked too, and for the same reason — its own comment says "adding a
 * package anywhere under `packages/` means adding a line here" and nothing was enforcing it. It
 * fails more quietly than the desktop image does: `npm ci` treats a workspace whose directory is
 * absent as one that does not exist, so the image builds, starts, and throws on its first import.
 */
const root = fileURLToPath(new URL("../../..", import.meta.url));

function workspaces(): string[] {
    const packages = readdirSync(new URL("../../", import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "plugins")
        .map((entry) => `packages/${entry.name}`);
    const plugins = readdirSync(new URL("../../plugins", import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/plugins/${entry.name}`);
    // **A directory under `packages/` is not a workspace; one with a `package.json` in it is.**
    // `packages/android` is a Gradle project that npm has never heard of, and reading the tree
    // without this made that directory a workspace nobody had a COPY line for — this test failing
    // about an image that was perfectly correct, which is the worst shape a guard can take.
    return [...packages, ...plugins].filter((workspace) => existsSync(`${root}${workspace}/package.json`)).sort();
}

describe.each(["infra/docker/Dockerfile", "infra/docker/Dockerfile.desktop", "infra/docker/Dockerfile.android"])(
    "%s",
    (path) => {
        it("copies a package.json for every workspace", () => {
            const dockerfile = readFileSync(`${root}${path}`, "utf8");
            const copied = new Set(
                [...dockerfile.matchAll(/^COPY (packages\/[\w-]+(?:\/[\w-]+)?)\/package\.json/gm)].map(
                    (match) => match[1]!
                )
            );
            const missing = workspaces().filter((workspace) => !copied.has(workspace));
            expect(missing, `add a COPY line to ${path} for: ${missing.join(", ")}`).toEqual([]);
        });
    }
);
