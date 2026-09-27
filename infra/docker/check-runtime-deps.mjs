// Fails an image build whose runtime tree cannot satisfy what its own workspaces declare.
//
//     node --experimental-import-meta-resolve /opt/check-runtime-deps.mjs packages/server
//
// Run from `/app` as the last step of a runtime stage in `Dockerfile`, with the workspace the image
// runs. For that workspace, and every `@note/*` workspace reachable from it through `dependencies`,
// each dependency is resolved the way `import` would resolve it *from that workspace's directory*,
// and the file it lands on has to exist. A failure lists every miss and exits 1.
//
// It exists because both ways this has broken produced a green build and an image that died on its
// first import: `@note/search-sql` absent from the manifests stage (npm then installs a smaller tree
// without complaint), and `v1.0.23`'s `drizzle-orm`, which npm had placed in
// `packages/server/node_modules` where the image did not look. A hand-written list of imports to try
// is what `verify-server` had then, and `drizzle-orm` was not on it.
//
// Third-party packages are not recursed into: their own dependencies live inside `node_modules`,
// which is copied whole, so where npm puts them is npm's business and not something an image can
// get wrong. What an image *can* get wrong is a workspace — its nested `node_modules`, its manifest,
// its `dist` — and that is what the walk covers.
//
// `import.meta.resolve` with a parent URL is what `--experimental-import-meta-resolve` enables. It
// does not check that the file an `exports` entry names is on disk, hence the `existsSync`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.cwd();
const start = process.argv.slice(2);
if (start.length === 0) {
    console.error("usage: check-runtime-deps.mjs <workspace dir>...");
    process.exit(2);
}

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

// Workspace name → directory, from what is actually in the image rather than the root's globs.
const workspaces = new Map();
for (const parent of ["packages", "packages/plugins"]) {
    const base = join(root, parent);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
        const dir = join(base, entry.name);
        if (entry.isDirectory() && existsSync(join(dir, "package.json"))) {
            workspaces.set(readManifest(dir).name, dir);
        }
    }
}

const queue = start.map((dir) => join(root, dir));
const seen = new Set();
const problems = [];
let checked = 0;

while (queue.length > 0) {
    const dir = queue.shift();
    if (seen.has(dir)) continue;
    seen.add(dir);

    const from = relative(root, dir);
    const parentUrl = pathToFileURL(join(dir, "package.json")).href;
    for (const name of Object.keys(readManifest(dir).dependencies ?? {})) {
        checked++;
        if (workspaces.has(name)) queue.push(workspaces.get(name));

        let url;
        try {
            url = import.meta.resolve(name, parentUrl);
        } catch (error) {
            // The package is there and has no bare-specifier entry for `import` — subpath-only, or
            // `require`-only. Whatever the code imports from it is below the package root, which
            // came with the directory.
            if (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") continue;
            problems.push(`${from}: ${name} — ${error.code ?? error.message}`);
            continue;
        }
        if (!url.startsWith("file:")) continue;
        const file = fileURLToPath(url);
        if (!existsSync(file)) problems.push(`${from}: ${name} resolves to ${relative(root, file)}, which is not here`);
    }
}

if (problems.length > 0) {
    console.error(`${problems.length} runtime dependencies do not resolve in this image:`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
}
console.log(`${checked} runtime dependencies resolve, across ${seen.size} workspaces`);
