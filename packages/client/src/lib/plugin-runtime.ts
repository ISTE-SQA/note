import * as loro from "loro-crdt";
import * as vue from "vue";

/**
 * Publishes the shell's runtime for plugin bundles (ADR 0004).
 *
 * A plugin's build rewrites `import { ref } from "vue"` into a read from `globalThis.__noteRuntime`,
 * because two Vue instances in one page cannot patch each other's VNodes and the browser cannot
 * resolve a bare specifier in a dynamically imported module without an import map — and an inline
 * `<script type="importmap">` needs the `script-src` hole the CSP in §2.4 exists to close.
 *
 * `loro-crdt` is shared for a related but worse reason. The shell owns the WASM instance behind every
 * `LoroDoc` it hands out through `DocumentHandle`, and `loro-codemirror` constructs `Cursor` and
 * `EphemeralStore` objects from the plugin's side of the boundary. Those have to be the same WASM
 * instance's types or they are simply foreign objects to the document they are handed to: a second
 * copy would disagree about peer identity and corrupt a document rather than fail to mount, which
 * makes it strictly worse than a second Vue.
 *
 * This module therefore has to be evaluated **before** the first `import()` of a plugin entry. It is
 * a module side effect rather than a function the loader might forget to call, and `state/plugins.ts`
 * imports it at the top of the module graph so the ordering is a static guarantee, not a convention.
 */
const runtime: NoteRuntime = {
    version: __NOTE_VERSION__,
    // The module *namespaces*, not hand-picked subsets: the plugin shim's export list is generated
    // from the real packages, so anything they export must be reachable here too.
    vue,
    loro
};

globalThis.__noteRuntime = runtime;

/** The same object the plugins see. Exported for `PlatformInfo.version` and for tests. */
export const pluginRuntime = runtime;
