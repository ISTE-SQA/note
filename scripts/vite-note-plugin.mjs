import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { signOrWarn } from "./lib/plugin-signing.mjs";

/**
 * Every file under a directory, as paths relative to it.
 *
 * Recursive because a plugin's assets are not flat: Excalidraw's fonts land in
 * `assets/excalidraw/fonts/<family>/`, and a listing that stopped at the top would declare the
 * bundle and miss the very files that made this necessary. A missing directory is not an error —
 * a plugin with no assets at all is a legitimate thing to build.
 */
async function walk(root, prefix = "") {
    let entries;
    try {
        entries = await readdir(join(root, prefix), { withFileTypes: true });
    } catch {
        return [];
    }
    const found = [];
    for (const entry of entries) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            found.push(...(await walk(root, name)));
        } else {
            found.push(name);
        }
    }
    return found;
}

/**
 * A plugin's version: a digest of what the build emitted (ADR 0102).
 *
 * Over the **bytes** of every file the manifest lists, and the manifest itself. Not a number anybody
 * writes — every first-party plugin said `1.0.0` for its whole life, which told a cache nothing — and
 * not only the file names: a file copied in `writeBundle` (Excalidraw's fonts) keeps its name while its
 * bytes change, and the manifest carries data (a container type's flags) that no file name reflects.
 * Deterministic, so rebuilding the same sources announces nothing to anybody.
 */
async function versionOf(root, names, manifest) {
    const hash = createHash("sha256");
    hash.update(JSON.stringify(manifest));
    for (const name of names) {
        hash.update(`\0${name}\0`);
        hash.update(await readFile(join(root, name)));
    }
    return hash.digest("hex").slice(0, 16);
}

/**
 * The build half of the plugin contract. Every plugin in `packages/plugins/*` uses this and nothing
 * else, so the layout the platform's asset proxy expects is produced in exactly one place.
 *
 * It does two things:
 *
 * 1. **Emits `plugin.json`.** The manifest a plugin author writes has no `frontend` section, because
 *    the entry and CSS filenames are content-hashed and therefore not known until the bundle exists.
 *    This plugin fills them in from the real output names, which is what makes immutable caching
 *    safe: a changed byte changes the hash, changes the manifest, and invalidates nothing else.
 *
 * 2. **Externalises the shell's runtime.** A plugin must not bundle its own copy of Vue. Two Vue
 *    runtimes in one page do not interoperate — a component compiled against one produces VNodes the
 *    other cannot patch — so the shell publishes its instance on `globalThis.__noteRuntime` before it
 *    imports any plugin, and `import ... from "vue"` inside a plugin is rewritten to read from there.
 *    See docs/adr/0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md.
 *
 * Bare specifiers cannot be resolved by the browser at all (there is no import map: a strict CSP and
 * an inline `<script type="importmap">` do not mix), which is why this is a build-time rewrite rather
 * than a runtime lookup.
 */

const require = createRequire(import.meta.url);

/** Modules the shell owns. Anything else a plugin imports is bundled into the plugin. */
const shared = {
    vue: "vue",
    "loro-crdt": "loro",
    // The primitives behind `@note/ui` (ADR 0004). Shared for correctness, not only for size: reka-ui
    // tracks its open dismissable layers in a module-level Set, and two copies would disagree about
    // which layer is on top. `@note/ui` itself is *not* here — it ships Vue SFCs, which this file
    // cannot introspect with `await import()`, so plugins bundle its (small) wrappers around this.
    "reka-ui": "reka"
};

const virtualPrefix = "\0note-runtime:";

async function shimFor(specifier, runtimeKey) {
    // The export list is read from the real package rather than hand-maintained: a Vue minor release
    // that adds an export would otherwise silently break the one plugin that used it.
    const module = await import(specifier);
    const names = Object.keys(module).filter((name) => name !== "default" && /^[A-Za-z_$][\w$]*$/.test(name));
    return [
        `const runtime = globalThis.__noteRuntime;`,
        `if (!runtime || !runtime[${JSON.stringify(runtimeKey)}]) {`,
        `    throw new Error(`,
        `        "This plugin was loaded without the Note shell runtime (missing ${runtimeKey}). " +`,
        `        "Plugins run inside the platform, not standalone."`,
        `    );`,
        `}`,
        `const shared = runtime[${JSON.stringify(runtimeKey)}];`,
        `export default shared;`,
        ...names.map((name) => `export const ${name} = shared[${JSON.stringify(name)}];`)
    ].join("\n");
}

/**
 * The half that rewrites an import of a module the shell owns to a shim reading the shell's
 * instance off `globalThis.__noteRuntime`, for a plugin that could resolve the module itself.
 */
function runtimeShared() {
    /** @type {Map<string, string>} */
    const shims = new Map();
    return {
        name: "note:runtime-shared",
        enforce: "pre",
        async resolveId(source) {
            if (source.startsWith(virtualPrefix)) {
                return source;
            }
            const runtimeKey = shared[source];
            if (!runtimeKey) {
                return null;
            }
            // Only shim what the plugin could actually resolve locally; a plugin that does not
            // depend on loro-crdt should get the normal "unresolved import" error, not a shim.
            try {
                require.resolve(source, { paths: [process.cwd()] });
            } catch {
                return null;
            }
            const id = `${virtualPrefix}${source}`;
            if (!shims.has(id)) {
                shims.set(id, await shimFor(source, runtimeKey));
            }
            return id;
        },
        load(id) {
            return id.startsWith(virtualPrefix) ? shims.get(id) : null;
        }
    };
}

/** The Vite build settings every plugin is built with: relative base, one CSS file, hashed names. */
function buildConfig(entry) {
    return {
        /**
         * Relative, and it has to be.
         *
         * A plugin is served from its own origin and reached through the platform's asset
         * proxy at `/api/plugins/<id>/assets/*`, so it has no idea at build time what
         * path it will be loaded from. With the default base of `/`, Vite's preload
         * helper turns a dynamic import into `/assets/<chunk>.js` — absolute, and
         * therefore resolved against whatever origin the *page* is on. Every chunk 404s
         * against the client's dev server, and a plugin that code-splits fails to load
         * at all rather than failing to load one feature.
         *
         * `"./"` makes the helper resolve against `import.meta.url`, which is the proxied
         * module URL, which is correct from any origin and any mount path.
         */
        base: "./",
        build: {
            target: "es2022",
            outDir: "dist",
            assetsDir: "assets",
            emptyOutDir: true,
            sourcemap: true,
            // One CSS file for the whole plugin: it is adopted into every shadow root
            // this plugin mounts into, and per-chunk stylesheets would mean tracking
            // which root has which sheet for no benefit at this size.
            cssCodeSplit: false,
            rollupOptions: {
                // A plugin is a library that happens not to use `build.lib`, and Vite's
                // application default (`false`) lets Rollup treat the entry's exports as
                // dead code: the bundle keeps the side effects and drops `export default`,
                // so the loader imports it and finds nothing.
                preserveEntrySignatures: "exports-only",
                input: entry,
                output: {
                    format: "es",
                    entryFileNames: "assets/[name]-[hash].js",
                    chunkFileNames: "assets/[name]-[hash].js",
                    assetFileNames: "assets/[name]-[hash][extname]"
                }
            }
        }
    };
}

/**
 * @param {object} options
 * @param {object} options.manifest The manifest without its `frontend` section — see `manifest.ts`.
 * @param {string} [options.entry] Entry module, relative to the plugin package. Defaults to src/index.ts.
 */
export function notePlugin({ manifest, entry = "src/index.ts" }) {
    /**
     * What `generateBundle` worked out, held until the output directory is finished.
     *
     * @type {{ dir: string, manifest: Record<string, unknown> } | undefined}
     */
    let pending;

    return [
        runtimeShared(),
        {
            name: "note:manifest",
            // `generateBundle` must run after Vite's own `vite:css-post`, which is where the extracted
            // stylesheet is added to the bundle. In the normal phase this hook sees the JS and the
            // sourcemap but no CSS, and every plugin would ship a manifest claiming it has no styles.
            enforce: "post",
            config() {
                return buildConfig(entry);
            },
            generateBundle(options, bundle) {
                const entryChunk = Object.values(bundle).find((output) => output.type === "chunk" && output.isEntry);
                if (!entryChunk) {
                    this.error("No entry chunk in the bundle; the plugin manifest cannot be written");
                }
                const css = Object.values(bundle)
                    .filter((output) => output.type === "asset" && output.fileName.endsWith(".css"))
                    .map((output) => `/${output.fileName}`);

                /*
                 * Every file the bundle is made of, named.
                 *
                 * `assets` above allowlists `/assets/*` by prefix, which is all a *proxy* needs to
                 * know — it is asked for one file at a time and only has to decide whether to fetch
                 * it. It is not enough for anything that has to fetch the bundle *before* it is
                 * asked for: the desktop app's offline copy (ADR 0041) can only keep a request it
                 * has already seen, so a chunk nobody has triggered yet — a CodeMirror language
                 * mode, a dialog behind a menu, a font — was simply missing with no server, and the
                 * plugin failed to load at the moment there was nothing to load it from.
                 *
                 * A prefix cannot be enumerated and an origin serving a plugin offers no listing, so
                 * the list has to come from the only thing that knows it. That used to be the bundle
                 * object — and the bundle is not the same thing as the output directory.
                 *
                 * **A file copied in `writeBundle` is not in the bundle**, and Excalidraw's fonts are
                 * exactly that: its own vite config copies them out of the library in `writeBundle`,
                 * because the alternative is the library fetching them from a public CDN that
                 * `connect-src 'self'` blocks. They were served happily online, declared nowhere, and
                 * so never copied — offline the drawing plugin waited on `Excalifont-Regular.woff2`
                 * and then failed, which reads as the container being broken.
                 *
                 * So the list is read off the disk in `closeBundle`, after every plugin's
                 * `writeBundle` has run. What is written down is then what is actually there, by
                 * construction, rather than what one hook happened to know about. Source maps are
                 * left out on purpose — they are two thirds of the bytes and nothing needs them to
                 * run.
                 */
                pending = {
                    dir: options.dir ?? "dist",
                    manifest: {
                        ...manifest,
                        frontend: {
                            entry: `/${entryChunk.fileName}`,
                            css,
                            // The proxy matches a trailing `*` as a prefix, so this allowlists exactly
                            // the build output and nothing else the plugin's origin happens to serve.
                            assets: ["/assets/*"]
                        }
                    }
                };
            },
            /**
             * Written last, when the output directory is finished.
             *
             * `closeBundle` runs after every `writeBundle`, which is the whole point: a plugin that
             * copies files in one — fonts, a wasm blob, anything a library insists on fetching for
             * itself — has finished doing so by now, and those files are as necessary offline as any
             * chunk Rollup emitted.
             */
            async closeBundle() {
                if (!pending) {
                    return;
                }
                const { dir, manifest: full } = pending;
                pending = undefined;
                const root = resolve(dir, "assets");
                const names = (await walk(root)).filter((name) => !name.endsWith(".map")).sort();
                const files = names.map((name) => `/assets/${name}`);
                // A version in the manifest source is ignored rather than trusted: the build's is the only one.
                const { id, ...rest } = { ...full, frontend: { ...full.frontend, files } };
                delete rest.version;
                const version = await versionOf(root, names, rest);
                await writeFile(join(dir, "plugin.json"), `${JSON.stringify({ id, version, ...rest }, null, 2)}\n`);
                // Signed last, over the files as they are on disk now (ADR 0233).
                await signOrWarn(dir, id);
            }
        }
    ];
}

/**
 * The whole Vite config of a plugin with a Vue and Tailwind UI, which is every plugin but the two
 * development fixtures: Vue, Tailwind, the plugin's own Vite plugins in the order given, then
 * {@link notePlugin}. Anything else a plugin needs — a worker format, a `define`, an alias — is
 * passed beside them and kept as it is.
 *
 * `manifest` and `entry` are {@link notePlugin}'s; `plugins` are the plugin's own, after Tailwind.
 *
 * @param {import("vite").UserConfig & { manifest: object, entry?: string }} options
 * @returns {import("vite").UserConfig}
 */
export function notePluginConfig({ manifest, entry, plugins = [], ...config }) {
    return { ...config, plugins: [vue(), tailwindcss(), ...plugins, ...notePlugin({ manifest, entry })] };
}
