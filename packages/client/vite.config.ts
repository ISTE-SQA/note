import { contentSecurityPolicy } from "./csp.ts";
import { nativeContract } from "./native-contract.ts";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

/**
 * Same-origin `/api` in development, so the CSP the plugin system relies on (D4) behaves identically
 * here and in production, and so the refresh cookie is first-party. Shared by the dev server and the
 * preview server rather than written twice: they answer at the same address, one after the other.
 */
const apiProxy = {
    "/api": {
        target: process.env.API_TARGET ?? "http://127.0.0.1:8080",
        changeOrigin: false,
        ws: true
    }
};

export default defineConfig({
    plugins: [vue(), tailwindcss(), contentSecurityPolicy(), nativeContract()],
    define: {
        // Published to plugins on `globalThis.__noteRuntime.version` (ADR 0004) and reported as
        // `PlatformInfo.version`. Read from package.json so the two cannot drift.
        __NOTE_VERSION__: JSON.stringify(version)
    },
    resolve: {
        alias: [
            { find: /^@\//, replacement: `${fileURLToPath(new URL("./src", import.meta.url))}/` },
            // `loro-crdt` ships four builds and picks between them by export condition. Left alone,
            // production gets `browser/` (which loads the WASM through `new URL(..., import.meta.url)`)
            // and development gets `bundler/`, which expects the bundler to turn a `.wasm` import into
            // a module — something Vite does not do, so the dev server would serve the raw bytes and
            // the shell would fail on its first `LoroDoc`. Pinning both to `browser/` also means the
            // synchronous `WebAssembly.Module` compile that `'wasm-unsafe-eval'` exists for is
            // exercised in development, where the CSP is applied too (see `csp.ts`).
            { find: /^loro-crdt$/, replacement: "loro-crdt/browser" }
        ]
    },
    optimizeDeps: {
        // That build reads its WASM relative to `import.meta.url`; pre-bundling it into `.vite/deps`
        // moves the module without moving the file it points at.
        exclude: ["loro-crdt"]
    },
    worker: {
        // The service worker and future CRDT workers are ES modules (Milestone 2).
        format: "es"
    },
    server: {
        // Overridable so a second stack can run beside the first — a worktree developing a plugin
        // against its own database while the main checkout keeps 4242/8080. Defaults unchanged, so
        // `npm run dev` in a fresh clone is what it always was.
        port: Number(process.env.CLIENT_PORT ?? 4242),
        host: "127.0.0.1",
        proxy: apiProxy
    },
    /*
     * `vite preview`: the **built** shell, where the dev server would be.
     *
     * Same port and the same `/api` proxy, because the thing being served has to be reachable at the
     * address everything else already names — `PUBLIC_ORIGIN`, and a desktop installation, which
     * keys its shell cache and its session by the server's URL and drops both when that changes.
     *
     * It is here for the desktop app more than for the browser. That app is meant to run on a built
     * shell it can cache and serve with no server (ADR 0039); pointed at a development server it can
     * only ever use one live, so offline is not testable against `vite dev` at all. Without the proxy
     * a preview would answer the shell and 404 every `/api` call under it, which is not a Note.
     */
    preview: {
        port: Number(process.env.CLIENT_PORT ?? 4242),
        host: "127.0.0.1",
        proxy: apiProxy
    },
    build: {
        target: "es2022",
        sourcemap: true,
        rollupOptions: {
            output: {
                format: "es"
            }
        }
    }
});
