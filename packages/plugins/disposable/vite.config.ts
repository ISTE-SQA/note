import { defineConfig } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

/** Build for the disposable fixture — a development-only test fixture. See `manifest.ts`. */
export default defineConfig({ plugins: [...notePlugin({ manifest })] });
