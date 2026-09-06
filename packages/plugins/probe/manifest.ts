import type { PluginManifestInput } from "@note/protocol";

/**
 * **This plugin is a test fixture.** It exists so the end-to-end suite can prove the isolation claims
 * in Note.md §2.4 — that a plugin cannot reach an external origin under `connect-src 'self'`, and
 * that its stylesheet cannot escape the shadow root it is mounted in. It is only ever installed in
 * development and must never be installed on a real instance.
 *
 * The manifest has no `frontend` section: `scripts/vite-note-plugin.mjs` fills that in from the real
 * content-hashed output names and emits the result as `dist/plugin.json`.
 */
export const manifest = {
    id: "dev.note.probe",
    version: "1.0.0",
    name: "Isolation probe",
    description: "Development-only test fixture: verifies plugin CSP and style isolation.",
    icon: "shield-alert",
    triggers: [],
    /**
     * The fixture's second job: giving the settings dialog's schema-driven form something real to
     * render (§6.4). Neither first-party plugin needs configuration, so without this the generator
     * would only ever be exercised by a hand-written test — and the field it *cannot* render matters
     * as much as the ones it can, because "unsupported field type" is a promise about what happens to
     * a value the platform does not understand: it is shown, and it is kept.
     *
     * The plugin's own code ignores these; nothing here changes what the probe does.
     */
    settings: {
        schema: {
            type: "object",
            title: "Probe settings",
            properties: {
                label: {
                    type: "string",
                    title: "Heading label",
                    description: "Shown above the probe buttons.",
                    default: "Isolation probe"
                },
                attempts: {
                    type: "integer",
                    title: "Attempts per probe",
                    description: "How many times each probe retries before it reports a result.",
                    default: 1
                },
                timeoutSeconds: {
                    type: "number",
                    title: "Probe timeout (seconds)",
                    default: 2.5
                },
                verbose: {
                    type: "boolean",
                    title: "Verbose logging",
                    description: "Log every probe step to the shell's logger.",
                    default: false
                },
                strictness: {
                    type: "string",
                    title: "Strictness",
                    enum: ["strict", "lenient"],
                    default: "strict"
                },
                // Deliberately unrenderable: the form generator supports scalars only, and this is
                // what proves it says so instead of quietly dropping the value.
                tags: {
                    type: "array",
                    title: "Tags",
                    items: { type: "string" }
                }
            },
            required: ["label"]
        }
    },
    containerTypes: [
        {
            type: "probe",
            // The sidebar's "New…" menu shows this verbatim, and `e2e/plugins.spec.ts` clicks it by
            // exact name — so it is "Probe", not the plugin's longer title.
            name: "Probe",
            icon: "flask-conical",
            creatableIn: ["directory", "probe-nest"],
            contains: [],
            referencable: false,
            copyable: false,
            requiresConfiguration: false,
            // The probe renders itself; it is not a place in the tree.
            structural: false,
            capabilities: []
            // No `agentSchema`: the agent has no business creating fixtures.
        },
        {
            /**
             * The capture fixture (ADR 0087). See `src/views/ProbeNest.vue` for what it is for.
             *
             * The two types that capture in earnest — a RocketChat server and a mail account — both
             * need somebody else's server to exist at all, so neither can be stood up by the
             * end-to-end suite. This can: it is a container with children, it declares the claim, and
             * it says which of its children it was asked to show.
             */
            type: "probe-nest",
            // Distinct from "Probe" as a whole word: `e2e/plugins.spec.ts` clicks the other one by
            // exact name out of the same menu.
            name: "Probe nest",
            icon: "boxes",
            creatableIn: ["directory"],
            contains: ["probe"],
            referencable: false,
            copyable: false,
            requiresConfiguration: false,
            // It has children *and* a view, which is the shape capture is interesting for: a place
            // the shell refuses to open could not be what a hit opens.
            structural: false,
            openCapture: true,
            capabilities: []
        },
        {
            /**
             * A **place whose plugin draws nothing** — the shape the platform lists for itself.
             *
             * The types that are really like this all need somebody else's server to exist: a wiki's
             * categories, a chat server's people, a calendar's months. This one needs nothing, so the
             * end-to-end suite can make one, put things in it and open it.
             *
             * The point is the absence: `structural: true` and no `render`, which used to mean the
             * shell refused the gesture and answered "its contents are in the sidebar". The platform
             * now draws the listing, and this is what proves it still does.
             */
            type: "probe-shelf",
            name: "Probe shelf",
            icon: "library",
            creatableIn: ["directory"],
            contains: ["probe", "document"],
            referencable: false,
            copyable: false,
            requiresConfiguration: false,
            structural: true,
            capabilities: []
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
