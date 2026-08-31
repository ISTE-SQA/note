import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Plugin } from "vite";

/**
 * The minimum desktop app this build of the shell needs.
 *
 * The desktop app fetches the shell from whichever server it is pointed at and caches it, so
 * upgrading a server upgrades every desktop client without anybody reinstalling anything (ADR 0039).
 * That only works while the shell asks for no more of the native side than the installed app has: a
 * build that used a bridge method added last month would, on a client from last year, be a window
 * that fails at load with no way to recover from inside itself.
 *
 * So the build emits this number beside `index.html`, the desktop app reads it before it loads
 * anything, and a shell that needs more than the installer offers is refused in favour of the copy
 * that shipped with it — with a line in settings saying a new installer is available.
 *
 * **Raise it in the same commit that starts using something new from `window.note`**, and raise
 * `nativeContract` in `packages/desktop/src/shell-source.ts` and `contract` in
 * `packages/desktop/preload.cjs` when the desktop app grows that thing. Never lower it, and never
 * reuse a number.
 */
export const shellNativeContract = 2;

/** What the file is called, and the one file the stamp below cannot cover: itself. */
const fileName = "native-contract.json";

/**
 * The name of this build, so that a copy of the shell can be trusted without being re-checked.
 *
 * The desktop app caches the shell it is served (ADR 0039) and has, until now, had no way to ask
 * whether the cache is still the shell — so it re-fetched every file that Vite did not content-hash,
 * on every request, for ever. That is the wrong question asked repeatedly. The right one is asked
 * once: *is this the same build?* This is what makes it answerable.
 *
 * It is a digest of the whole output — every file's path and contents — rather than the version in
 * `package.json`, which is unchanged between two development builds of two different trees and would
 * therefore certify a stale copy as current. It covers `public/` too, which is the half a digest of
 * `index.html` would miss: `theme.js` is loaded by an unhashed name, so a change to it moves nothing
 * else at all.
 *
 * Deterministic, so a rebuild of the same sources produces the same name and invalidates nothing.
 */
function stamp(directory: string): string {
    const digest = createHash("sha256");
    for (const path of walk(directory).sort()) {
        if (path === fileName) {
            continue;
        }
        digest.update(path);
        digest.update(
            createHash("sha256")
                .update(readFileSync(join(directory, path)))
                .digest()
        );
    }
    return digest.digest("hex").slice(0, 16);
}

function walk(directory: string, root = directory): string[] {
    return readdirSync(directory).flatMap((entry) => {
        const path = join(directory, entry);
        return statSync(path).isDirectory() ? walk(path, root) : [relative(root, path).split(sep).join("/")];
    });
}

export function nativeContract(): Plugin {
    let outDir = "dist";
    return {
        name: "note:native-contract",
        apply: "build",
        configResolved(config) {
            outDir = join(config.root, config.build.outDir);
        },
        generateBundle() {
            this.emitFile({
                type: "asset",
                fileName,
                source: `${JSON.stringify({ contract: shellNativeContract }, null, 2)}\n`
            });
        },
        /**
         * Written last, and from the directory rather than from the bundle.
         *
         * `generateBundle` sees what Rollup emitted, which is everything under `/assets/` and nothing
         * from `public/` — those are copied by Vite itself, on the way out. A stamp that omitted them
         * would say "unchanged" about a build in which `theme.js` had changed, which is precisely the
         * file that has no hash in its name and therefore nothing else to give it away.
         */
        closeBundle() {
            const path = join(outDir, fileName);
            writeFileSync(
                path,
                `${JSON.stringify({ contract: shellNativeContract, build: stamp(outDir) }, null, 2)}\n`
            );
        }
    };
}
