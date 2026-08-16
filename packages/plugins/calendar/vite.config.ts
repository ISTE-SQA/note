import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { notePlugin } from "../../../scripts/vite-note-plugin.mjs";
import { manifest } from "./manifest";

export default defineConfig({ plugins: [vue(), tailwindcss(), ...notePlugin({ manifest })] });
