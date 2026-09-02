import type { PluginManifestInput } from "@note/protocol";

/**
 * **This plugin is a test fixture, and its whole purpose is to be switched off.**
 *
 * `e2e/plugins.spec.ts` proves that disabling a plugin takes its container types out of the registry
 * — the shell stops drawing them and says which plugin is missing — and then that enabling it brings
 * them back. Doing that to a plugin any *other* spec relies on is not a test, it is a race: plugins
 * are installed per **instance** while the suite's accounts are per worker, so a plugin disabled in
 * one worker is disabled for every worker at once.
 *
 * It used to be the isolation probe, which eight tests across `containers.spec.ts` and
 * `shell.spec.ts` depend on. For the second or so it spent disabled, those tests saw `probe`,
 * `probe-nest` and `probe-shelf` genuinely vanish: a pane drawn for one unmounted mid-test, taking
 * whatever had been typed into it with it. Every layer was behaving correctly and the failures
 * looked like flaky tests in files that had nothing to do with plugins.
 *
 * So this exists instead, and nothing else may ever depend on it. It has one container type, it
 * draws one line of text, and it is safe to turn off at any moment. It is only ever installed in
 * development and must never be installed on a real instance.
 *
 * The manifest has no `frontend` section: `scripts/vite-note-plugin.mjs` fills that in from the real
 * content-hashed output names and emits the result as `dist/plugin.json`.
 */
export const manifest = {
    id: "dev.note.disposable",
    version: "0.1.0",
    name: "Disposable fixture",
    description: "Development-only test fixture: exists to be disabled and enabled again.",
    icon: "power",
    triggers: [],
    containerTypes: [
        {
            type: "disposable",
            // `e2e/plugins.spec.ts` finds the row by this name, so it is short and unambiguous.
            name: "Disposable",
            icon: "power",
            creatableIn: ["directory"],
            contains: [],
            referencable: false,
            copyable: false,
            requiresConfiguration: false,
            // It draws itself, which is the point: disabling the plugin has to be *visible*, and a
            // structural type would have been drawn by the platform whether the plugin was there
            // or not.
            structural: false,
            capabilities: []
            // No `agentSchema`: the agent has no business creating fixtures.
        }
    ]
} satisfies PluginManifestInput;
