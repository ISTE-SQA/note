/// <reference types="vite/client" />

import type * as loroRuntime from "loro-crdt";
import type * as rekaRuntime from "reka-ui";
import type * as vueRuntime from "vue";

declare global {
    /**
     * The shell's own module instances, published on the global object before the first plugin module
     * is imported. Plugin bundles do not carry Vue or Loro: `scripts/vite-note-plugin.mjs` rewrites
     * their `import ... from "vue"` and `import ... from "loro-crdt"` into shims that read from here,
     * so there is exactly one Vue runtime and one WASM instance in the page. See
     * `docs/adr/0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md`.
     *
     * This is not a plugin API. Plugins reach the platform through `@note/plugin-api`; anything that
     * reads `__noteRuntime` by hand is reaching around the contract.
     */
    interface NoteRuntime {
        /** Platform version. `loader` refuses nothing on it yet — see the ADR's consequences. */
        version: string;
        vue: typeof vueRuntime;
        /**
         * One WASM instance for the page. A plugin's editor builds `Cursor` objects from it and hands
         * them to documents the shell created (`editor-document/editor/presence.ts`), so a second
         * copy would corrupt data rather than merely fail to mount.
         */
        loro: typeof loroRuntime;
        /**
         * The primitives behind `@note/ui` (ADR 0004). Shared for the same reason as Loro rather than
         * for size: reka-ui keeps its open dismissable layers in a module-level `Set`, so two copies
         * would each believe theirs is the topmost — and a select opened inside a plugin would stop
         * dismissing correctly above a dialog opened by the shell.
         */
        reka: typeof rekaRuntime;
    }

    // `var` is the only declaration form that adds a property to `globalThis`.
    var __noteRuntime: NoteRuntime | undefined;

    /** Injected by Vite from `package.json`; see `vite.config.ts`. */
    const __NOTE_VERSION__: string;
}

export {};
