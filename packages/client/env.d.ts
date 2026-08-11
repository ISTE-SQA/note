/// <reference types="vite/client" />

import type * as vueRuntime from "vue";

declare global {
    /**
     * The shell's own module instances, published on the global object before the first plugin module
     * is imported. Plugin bundles do not carry Vue: `scripts/vite-note-plugin.mjs` rewrites their
     * `import ... from "vue"` into a shim that reads from here, so there is exactly one Vue runtime
     * and one reactivity system in the page. See `docs/adr/0004-plugin-runtime-and-mounting.md`.
     *
     * This is not a plugin API. Plugins reach the platform through `@note/plugin-api`; anything that
     * reads `__noteRuntime` by hand is reaching around the contract.
     */
    interface NoteRuntime {
        /** Platform version. `loader` refuses nothing on it yet — see the ADR's consequences. */
        version: string;
        vue: typeof vueRuntime;
    }

    // `var` is the only declaration form that adds a property to `globalThis`.
    var __noteRuntime: NoteRuntime | undefined;

    /** Injected by Vite from `package.json`; see `vite.config.ts`. */
    const __NOTE_VERSION__: string;
}

export {};
