import tailwindcss from "@tailwindcss/vite";
import { createRequire } from "node:module";
import { cp, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

const require = createRequire(import.meta.url);

/**
 * Excalidraw's fonts, copied into the plugin's own assets.
 *
 * The library loads them at runtime from `window.EXCALIDRAW_ASSET_PATH`, and its fallback is a public
 * CDN — which `connect-src 'self'` (D4) blocks and rightly so. So the font files ship with the plugin
 * and `src/react/mount.tsx` points the library at them, resolved against `import.meta.url` so the
 * answer is the platform's asset proxy whatever origin the plugin is served from.
 *
 * `Xiaolai` is left behind on purpose: it is 13 MB of the 14, it is a deprecated font the picker does
 * not offer (`showDeprecatedFonts` is off), and a drawing that asks for it falls back to a font that
 * is here rather than fetching from anywhere.
 */
function excalidrawFonts(): Plugin {
    const skip = new Set(["Xiaolai"]);
    return {
        name: "note:excalidraw-fonts",
        async writeBundle(options) {
            const from = join(dirname(require.resolve("@excalidraw/excalidraw")), "fonts");
            const to = resolve(options.dir ?? "dist", "assets/excalidraw/fonts");
            for (const entry of await readdir(from, { withFileTypes: true })) {
                if (entry.isDirectory() && !skip.has(entry.name)) {
                    await cp(join(from, entry.name), join(to, entry.name), { recursive: true });
                }
            }
        }
    };
}

export default defineConfig({
    plugins: [vue(), tailwindcss(), excalidrawFonts(), ...notePlugin({ manifest })],
    // React reads `process.env.NODE_ENV` at module scope, and nothing defines `process` in a browser.
    // Vite substitutes this for an application build; a plugin is a library build, where it does not.
    define: { "process.env.NODE_ENV": JSON.stringify("production") }
});
