#!/usr/bin/env node
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Bundles every plugin backend — `packages/plugins/<name>/service/main.ts` — into
 * `packages/plugins/<name>/lib/service.js`, which the service image runs with plain `node`.
 *
 * Only the plugin's own code is bundled: `service/` and whatever it imports from `src/`. Every bare
 * specifier stays an import (`packages: "external"`), so third-party packages and the `@note/*`
 * workspaces still come from the `npm ci --omit=dev --workspace` tree the image installs, and
 * `check-runtime-deps.mjs` still describes what the image actually loads. A dependency a service
 * imports and does not declare fails there, as it did before.
 *
 * `lib/` and not `dist/`, because `dist/` is the browser bundle and the plugin origin serves all of
 * it. And beside `service/` rather than anywhere else, because the bundle resolves packages from where
 * it sits — `mail/service/flowed.ts` asks `createRequire(import.meta.url)` for mailparser — and from
 * `lib/` the walk up to `node_modules` is the same one `service/` takes.
 *
 * Development does not use this: `npm run -w <plugin> service` is still `tsx watch`, for the reload.
 * esbuild is the transform tsx applies too, reading the same tsconfig, so the two run the same code.
 */

const plugins = resolve(fileURLToPath(new URL("../packages/plugins", import.meta.url)));

const services = readdirSync(plugins, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(plugins, entry.name, "service/main.ts")))
    .map((entry) => join(plugins, entry.name));

await Promise.all(
    services.map(async (dir) => {
        const outfile = join(dir, "lib/service.js");
        await build({
            entryPoints: [join(dir, "service/main.ts")],
            outfile,
            bundle: true,
            platform: "node",
            format: "esm",
            target: "node24",
            packages: "external",
            // Stack traces in a pod name `service/*.ts`, with `--enable-source-maps` in the image's CMD.
            sourcemap: true,
            logLevel: "warning"
        });
        console.log(`service: ${relative(process.cwd(), outfile)}`);
    })
);
