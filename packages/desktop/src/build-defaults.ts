/**
 * What this installer was built knowing about the instance it is for (ADR 0101).
 *
 * An installer is published *to* an instance and then downloaded *from* it, so by the time somebody
 * runs it the address is a fact the build already had — and asking them to type it back in is asking
 * a question we know the answer to. Worse for the university case: a server that is only reachable
 * over the VPN answers "could not reach a Note server at that address" to a correct address typed on
 * a home network, with the reason folded away behind a summary nobody has a reason to open.
 *
 * ### Why a file rather than a compiled-in constant
 *
 * The main process is compiled once by `tsc -b` and packaged many times — the same `dist/` can be
 * packaged for two instances — so baking the value into a source file would mean the build output
 * depending on which instance is being built for. `scripts/package.mjs` writes this beside the
 * compiled code instead, immediately before electron-builder runs, and `electron-builder.yml` ships
 * `dist/**` as it already did.
 *
 * ### Absent is a legitimate state, and the common one in a checkout
 *
 * `npm run dev` never writes the file and must not need it: a developer's app asks which server, the
 * way it always has. So a missing or unreadable file is **empty defaults**, never an error — the only
 * thing that can go wrong here is a first-run page that asks one more question than it had to.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SetupDefaults } from "./setup-page.js";

/** Written by `packages/desktop/scripts/package.mjs`, beside the compiled main process. */
const fileName = "build-defaults.json";

let cached: SetupDefaults | undefined;

/**
 * The baked defaults, read once.
 *
 * Read through `import.meta.url` rather than `app.getAppPath()` so that this module answers the same
 * way in a unit test, in `npm run dev` and inside an asar — the file, if there is one, is always the
 * one next to this module.
 */
export function buildDefaults(): SetupDefaults {
    if (cached) {
        return cached;
    }
    cached = read();
    return cached;
}

function read(): SetupDefaults {
    let raw: string;
    try {
        raw = readFileSync(fileURLToPath(new URL(fileName, import.meta.url)), "utf8");
    } catch {
        // No file: a checkout, or an installer built without `--server`. Both are ordinary.
        return {};
    }
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const defaults: SetupDefaults = {};
        // Validated rather than trusted, because a bad value here would be a first-run page that
        // cannot be used at all — and this file is written by a build script, which is exactly the
        // kind of thing that gets edited by hand once.
        if (typeof parsed.url === "string" && parsed.url.trim()) {
            defaults.url = parsed.url.trim();
        }
        if (parsed.vpnRequired === true) {
            defaults.vpnRequired = true;
        }
        return defaults;
    } catch {
        return {};
    }
}
