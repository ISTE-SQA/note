import * as vue from "vue";

/**
 * Publishes the shell's runtime for plugin bundles (ADR 0004).
 *
 * A plugin's build rewrites `import { ref } from "vue"` into a read from `globalThis.__noteRuntime`,
 * because two Vue instances in one page cannot patch each other's VNodes and the browser cannot
 * resolve a bare specifier in a dynamically imported module without an import map — and an inline
 * `<script type="importmap">` needs the `script-src` hole the CSP in §2.4 exists to close.
 *
 * This module therefore has to be evaluated **before** the first `import()` of a plugin entry. It is
 * a module side effect rather than a function the loader might forget to call, and `state/plugins.ts`
 * imports it at the top of the module graph so the ordering is a static guarantee, not a convention.
 */
const runtime: NoteRuntime = {
    version: __NOTE_VERSION__,
    // The module *namespace*, not a hand-picked subset: the plugin shim's export list is generated
    // from the real package, so anything Vue exports must be reachable here too.
    vue
};

globalThis.__noteRuntime = runtime;

/** The same object the plugins see. Exported for `PlatformInfo.version` and for tests. */
export const pluginRuntime = runtime;
