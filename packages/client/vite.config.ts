import { contentSecurityPolicy } from "./csp.ts";
import { nativeContract } from "./native-contract.ts";
import { wasmSourceMap } from "./wasm-source-map.ts";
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
    plugins: [vue(), tailwindcss(), contentSecurityPolicy(), wasmSourceMap(), nativeContract()],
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
    /*
     * `vite dev`: hot module replacement, and **not part of the development stack**.
     *
     * `npm run dev` runs one client setup and it is the watch build below — a rebuild costs a couple
     * of seconds and a reload, and in exchange there is exactly one shell, at one address, and it is
     * the real one. Two would mean two answers to "what is at 4242", which is the question the
     * desktop app, the render service and the end-to-end suite are all asking.
     *
     * This is left runnable by hand (`npm run -w @note/client dev`) for a session of dense CSS work
     * where the reload is the cost that matters. It is on `CLIENT_DEV_PORT` so that starting one
     * cannot take the address the built shell is meant to answer at.
     */
    server: {
        // Overridable so a second stack can run beside the first — a worktree developing a plugin
        // against its own database while the main checkout keeps its own ports.
        port: Number(process.env.CLIENT_DEV_PORT ?? 4243),
        host: "127.0.0.1",
        proxy: apiProxy
    },
    /*
     * `vite preview`: the **built** shell, and **this is what 4242 is**.
     *
     * `CLIENT_PORT` is the address everything else already names — `PUBLIC_ORIGIN`, the render
     * service, `CLIENT_URL` and the end-to-end suite, and a desktop installation, which keys its
     * shell cache and its session by the server's URL and drops both when that changes. So what
     * answers there has to be the real application, not a development server that happens to look
     * like one.
     *
     * It is here for the desktop app more than for the browser. That app is meant to run on a built
     * shell it can cache and serve with no server (ADR 0039), and it can tell the difference: a shell
     * with `/@vite/client` in it is used live, never written down, and any cache an earlier launch
     * left is **deleted** (`packages/desktop/src/shell-source.ts`). Pointed at `vite dev` the app is
     * therefore not the app — offline mode cannot be reached at all, and nothing says so. The proxy
     * matters for the same reason: without it a preview answers the shell and 404s every `/api` call
     * under it, which is not a Note.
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
