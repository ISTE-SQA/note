import { contentSecurityPolicy } from "./csp";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
    plugins: [vue(), tailwindcss(), contentSecurityPolicy()],
    define: {
        // Published to plugins on `globalThis.__noteRuntime.version` (ADR 0004) and reported as
        // `PlatformInfo.version`. Read from package.json so the two cannot drift.
        __NOTE_VERSION__: JSON.stringify(version)
    },
    resolve: {
        alias: {
            "@": fileURLToPath(new URL("./src", import.meta.url))
        }
    },
    worker: {
        // The service worker and future CRDT workers are ES modules (Milestone 2).
        format: "es"
    },
    server: {
        port: 4242,
        host: "127.0.0.1",
        proxy: {
            // Same-origin in development too, so the CSP the plugin system relies on (D4) behaves
            // identically here and in production, and so the refresh cookie is first-party.
            "/api": {
                target: "http://127.0.0.1:8080",
                changeOrigin: false,
                ws: true
            }
        }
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
