import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, posix } from "node:path";
import { extractFile, listPackage } from "@electron/asar";

/**
 * Checks that every module the packaged app imports is actually **inside** the package.
 *
 * This exists because of a failure that no test in this repository could have caught. The main
 * process imported `@note/container-model` and never declared it as a dependency; in the workspace
 * that resolves — every package is linked at the root, so the whole suite and `npm run dev` are
 * happy — and `electron-builder` copies only what is *declared*. The installer was therefore built,
 * signed off and published with a hole in it, and the app died on the first line of the store with
 * `ERR_MODULE_NOT_FOUND`. On both platforms. The tests were green the entire time, because a test
 * runs in a dependency graph the installer does not have.
 *
 * So the check has to be on the artefact rather than on the source: walk the code we wrote as it
 * exists in the asar, take every bare specifier out of it, and resolve each one the way Node will —
 * up through `node_modules`, into the package's `exports` — against the archive's own contents.
 * Anything that does not land on a file that is really in there is a crash at startup.
 *
 * Only our own code is scanned: `dist/`, the preload, and the `@note/*` packages beside it. Those
 * are the manifests we maintain by hand. Third-party packages arrive with their own, and npm has
 * already resolved their closure; scanning them would mean reading thousands of files to relitigate
 * a question that was answered at install time — and would trip over every optional require in them.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** Provided by the runtime, so it is in no `node_modules` and is not missing when it is not there. */
const provided = new Set(["electron"]);

const archives = process.argv.slice(2).length > 0 ? process.argv.slice(2) : discover(join(root, "out"));
if (archives.length === 0) {
    console.error("No app.asar found to check. Package first, or pass paths.");
    process.exit(1);
}

let failed = false;
for (const archive of archives) {
    const holes = check(archive);
    const label = archive.replace(`${root}/`, "");
    if (holes.length === 0) {
        console.log(`${label}: every import resolves`);
        continue;
    }
    failed = true;
    console.error(`${label}: ${holes.length} import(s) that will not resolve at runtime`);
    for (const hole of holes) {
        console.error(`  ${hole.from} imports "${hole.specifier}"`);
    }
}
if (failed) {
    console.error("\nA package that is imported has to be a declared dependency, or it is not copied in.");
}
process.exit(failed ? 1 : 0);

/** Every `app.asar` under an electron-builder output directory; a macOS bundle keeps its own inside itself. */
function discover(out) {
    if (!existsSync(out)) {
        return [];
    }
    const found = [];
    for (const entry of readdirSync(out, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue;
        }
        const dir = join(out, entry.name);
        const bundles = readdirSync(dir).filter((name) => name.endsWith(".app"));
        const resources = [join(dir, "resources"), ...bundles.map((name) => join(dir, name, "Contents", "Resources"))];
        found.push(...resources.map((path) => join(path, "app.asar")).filter((path) => existsSync(path)));
    }
    return found;
}

function check(archive) {
    const unpacked = `${archive}.unpacked`;
    const inside = new Set(listPackage(archive, { isPack: false }));
    /** Reads a path out of the archive, or out of the directory holding what was left unpacked. */
    const read = (path) => {
        const loose = join(unpacked, path);
        if (existsSync(loose)) {
            return readFileSync(loose, "utf8");
        }
        return extractFile(archive, path.replace(/^\//, "")).toString("utf8");
    };
    const has = (path) => inside.has(path) || existsSync(join(unpacked, path));

    const holes = [];
    for (const file of inside) {
        if (!ours(file)) {
            continue;
        }
        for (const specifier of specifiers(read(file))) {
            if (specifier.startsWith("node:") || provided.has(specifier)) {
                continue;
            }
            if (specifier.startsWith(".") || specifier.startsWith("/")) {
                continue; // A relative import inside our own tree; `tsc` has already checked it.
            }
            if (resolve(specifier, posix.dirname(file), read, has) === undefined) {
                holes.push({ from: file, specifier });
            }
        }
    }
    return holes;
}

/** Code from this repository, as opposed to a dependency npm installed. */
function ours(file) {
    if (!/\.(js|cjs|mjs)$/.test(file)) {
        return false;
    }
    return file.startsWith("/dist/") || file === "/preload.cjs" || file.startsWith("/node_modules/@note/");
}

/**
 * Bare specifiers, from static imports, re-exports and the dynamic forms of both.
 *
 * The clause between `import`/`export` and `from` may not contain a quote, and saying so is what
 * keeps `z.discriminatedUnion("from", […])` from reading as a re-export: without it the match runs
 * from the `export` through the string literal and captures whatever follows as a package name.
 */
function specifiers(source) {
    const found = new Set();
    const patterns = [
        /(?:^|[\s;}])(?:import|export)\s[^;"']*?from\s*["']([^"']+)["']/g,
        /(?:^|[\s;}=(])import\s*\(\s*["']([^"']+)["']\s*\)/g,
        /(?:^|[\s;}=(])require\s*\(\s*["']([^"']+)["']\s*\)/g,
        /(?:^|[\s;}])import\s*["']([^"']+)["']/g
    ];
    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            found.add(match[1]);
        }
    }
    return found;
}

/** `@scope/name/deep` -> `@scope/name`; `name/deep` -> `name`. */
function packageName(specifier) {
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Node's own algorithm, narrowed to what a packaged app does: walk up, then read `exports`. */
function resolve(specifier, from, read, has) {
    const name = packageName(specifier);
    const subpath = `.${specifier.slice(name.length)}`;
    let dir = from;
    for (;;) {
        const home = posix.join(dir, "node_modules", name);
        if (has(`${home}/package.json`)) {
            return entry(home, subpath, read, has);
        }
        if (dir === "/" || dir === ".") {
            return undefined;
        }
        dir = posix.dirname(dir);
    }
}

/** The file a package's manifest points a subpath at, if that file is in the archive. */
function entry(home, subpath, read, has) {
    let manifest;
    try {
        manifest = JSON.parse(read(`${home}/package.json`));
    } catch {
        return undefined;
    }
    const candidates = [];
    if (manifest.exports !== undefined) {
        candidates.push(...targets(manifest.exports, subpath));
    }
    if (subpath === ".") {
        candidates.push(manifest.module, manifest.main, "./index.js");
    } else {
        candidates.push(subpath, `${subpath}.js`, `${subpath}/index.js`);
    }
    for (const candidate of candidates) {
        if (typeof candidate !== "string") {
            continue;
        }
        const path = posix.join(home, candidate);
        if (has(path)) {
            return path;
        }
    }
    return undefined;
}

/**
 * Every file an `exports` map could mean for one subpath.
 *
 * Deliberately generous: it collects all the conditions rather than picking the one Node would, and
 * a hit on any of them is enough. Getting the condition order wrong here would fail a build over a
 * package that resolves perfectly well, which is a worse outcome than missing an exotic map — the
 * hole this is looking for is a package that is not there at all.
 */
function targets(exports, subpath) {
    if (typeof exports === "string") {
        return subpath === "." ? [exports] : [];
    }
    if (Array.isArray(exports)) {
        return exports.flatMap((each) => targets(each, subpath));
    }
    if (typeof exports !== "object" || exports === null) {
        return [];
    }
    const keys = Object.keys(exports);
    if (!keys.some((key) => key.startsWith("."))) {
        // A bare condition map: `{ import: …, require: … }`, which only ever describes ".".
        return subpath === "." ? keys.flatMap((key) => targets(exports[key], ".")) : [];
    }
    const found = [];
    for (const key of keys) {
        if (key === subpath) {
            found.push(...conditions(exports[key]));
        } else if (key.includes("*")) {
            const [before, after] = key.split("*");
            if (subpath.startsWith(before) && subpath.endsWith(after)) {
                const filled = subpath.slice(before.length, subpath.length - after.length);
                found.push(...conditions(exports[key]).map((each) => each.replace("*", filled)));
            }
        }
    }
    return found;
}

function conditions(value) {
    if (typeof value === "string") {
        return [value];
    }
    if (Array.isArray(value)) {
        return value.flatMap(conditions);
    }
    if (typeof value === "object" && value !== null) {
        return Object.values(value).flatMap(conditions);
    }
    return [];
}
