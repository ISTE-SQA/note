import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

export default defineConfig({
    plugins: [vue(), tailwindcss(), ...notePlugin({ manifest })],
    /**
     * The language server runs in a worker, and the worker is a module.
     *
     * Vite's default worker format is `iife`, which cannot hold an import graph — and this one's is
     * `@hylimo/language-server`, the interpreter, the layout engine and a WASM font subsetter. The
     * worker is created with `new Worker(new URL("./server-worker.ts", import.meta.url), { type:
     * "module" })`, so `es` is also what the browser is being promised.
     *
     * The output names match the ones `notePlugin` sets for the main bundle, because the manifest it
     * writes allowlists exactly `/assets/*` for the platform's proxy: a chunk emitted anywhere else
     * would be fetched from a path the proxy refuses, and the diagram would render nothing with a
     * 403 in the console.
     */
    worker: {
        format: "es",
        rollupOptions: {
            output: {
                entryFileNames: "assets/[name]-[hash].js",
                chunkFileNames: "assets/[name]-[hash].js",
                assetFileNames: "assets/[name]-[hash][extname]"
            }
        }
    },
    /**
     * `@hylimo/language-server` reaches for `process.env.NODE_ENV` through its Node-flavoured
     * dependencies, and nothing defines `process` in a worker. Vite substitutes this for an
     * application build; a plugin is a library build, where it does not.
     */
    define: { "process.env.NODE_ENV": JSON.stringify("production") }
});
