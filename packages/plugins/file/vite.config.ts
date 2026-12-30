import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { notePluginConfig } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

export default notePluginConfig({
    manifest,
    resolve: {
        alias: {
            /**
             * The Office parsers' WebAssembly, by path (ADR 0225). `@silurus/ooxml`'s `exports` do not
             * name the `.wasm` files, and the component has to: it reads them beside its own bundle
             * and hands them to the sandbox, which has no network to fetch them with.
             */
            "ooxml-dist": fileURLToPath(new URL("../../../node_modules/@silurus/ooxml/dist", import.meta.url))
        }
    },
    worker: {
        /**
         * The sandbox's bundles are `?worker&url` entries, which is Vite's way of building a script
         * of its own with everything inlined. Classic and not a module: a document with an opaque
         * origin loads a module from the shell's origin only through CORS, and a classic script
         * needs none.
         */
        format: "iife",
        plugins: () => [classicParseWorkers(), unlinkedSourceMaps()]
    },
    build: {
        /**
         * This is the first plugin with a lazily-loaded chunk (pdf.js, see `src/pdf.ts`), and Vite's
         * preload helper builds its `<link rel="modulepreload">` hrefs by prefixing `/` — which is the
         * *shell's* root, not the asset proxy the plugin is actually served from, so every preload
         * would 404. The dynamic `import()` itself is emitted as a relative specifier and resolves
         * correctly against the entry module's URL, so switching the preloading off costs a warm
         * connection on the one chunk that is loaded on demand anyway.
         */
        modulePreload: false
    }
});

/**
 * `@silurus/ooxml`'s parse workers, started as classic workers instead of module ones (ADR 0225).
 *
 * The library builds each parser's worker from a `blob:` URL with `type: "module"`, and Chromium will
 * not start a module worker from a `blob:` URL in a document with an opaque origin — which is what
 * the sandbox is, on purpose. It fails with an error event and no message (measured 2026-10-07: the
 * same worker as a classic one starts and compiles WebAssembly). The worker's code is plain script
 * apart from one line the library prepends, `URL.revokeObjectURL(import.meta.url)`, which only
 * tidies up the blob URL; so that line goes, and so does `type: "module"`.
 *
 * Loud: a library upgrade that writes either differently fails this build rather than shipping a
 * viewer that cannot start. Spacing is left open and `marker` is looked for on its own, because 0.91
 * began shipping minified, the exact text stopped matching, and the build passed with no worker changed.
 */
function classicParseWorkers(): Plugin {
    const marker = "URL.revokeObjectURL(import.meta.url)";
    const prelude = /new Blob\(\[\s*"URL\.revokeObjectURL\(import\.meta\.url\);",\s*/g;
    const moduleWorker = /(new Worker\([^{]*\{)\s*type:\s*"module",/g;
    return {
        name: "note:classic-ooxml-parse-workers",
        transform(code, id) {
            if (!id.includes("/@silurus/ooxml/dist/") || !code.includes(marker)) {
                return null;
            }
            const preludes = code.match(prelude)?.length ?? 0;
            const workers = code.match(moduleWorker)?.length ?? 0;
            if (preludes !== 1 || workers !== 2) {
                throw new Error(
                    `${id}: expected one inline worker started two ways, found ${preludes} and ${workers}; ` +
                        "the sandbox needs them classic (see classicParseWorkers)"
                );
            }
            return { code: code.replace(prelude, "new Blob([").replace(moduleWorker, "$1"), map: null };
        }
    };
}

/**
 * The sandbox's bundles keep their source maps but do not name them.
 *
 * A `//# sourceMappingURL=` comment is DevTools' cue to fetch the map, and from inside the sandbox
 * that fetch is the frame's own: `connect-src blob: data:` refuses it, and the console says so every
 * time a document opens. "Hidden" maps are still written beside the bundle, for a person who loads
 * one into DevTools by hand.
 */
function unlinkedSourceMaps(): Plugin {
    return {
        name: "note:unlinked-sandbox-source-maps",
        outputOptions(options) {
            return options.sourcemap ? { ...options, sourcemap: "hidden" } : null;
        }
    };
}
