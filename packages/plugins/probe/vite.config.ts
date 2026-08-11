import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

/** Build for the isolation probe — a development-only test fixture. See `manifest.ts`. */
export default defineConfig({ plugins: [vue(), ...notePlugin({ manifest })] });
