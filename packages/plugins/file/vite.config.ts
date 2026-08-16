import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

export default defineConfig({
    plugins: [vue(), tailwindcss(), ...notePlugin({ manifest })],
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
