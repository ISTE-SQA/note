import { everyChild } from "@note/plugin-api";
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";
import { manifest } from "../manifest";
import ProbeHit from "./views/ProbeHit.vue";
import ProbeNest from "./views/ProbeNest.vue";
import ProbePanel from "./views/ProbePanel.vue";
import { nestFor } from "./lib/nests";
import { probeExternalFetch, probeExternalWebSocket } from "./lib/probes";
import "./style.css";

/**
 * **This plugin is a test fixture.** It exists so the end-to-end suite can prove the isolation claims
 * in Note.md §2.4 — that a plugin cannot reach an external origin under `connect-src 'self'` (D4),
 * and that its stylesheet cannot escape the shadow root it is mounted into. It is only ever
 * installed in development and has no place on a real instance.
 *
 * It is also the smallest possible real plugin, which makes it the canary for the loader itself: if
 * the probe renders at all, the manifest, the asset proxy, the runtime shim and the shadow-root
 * mount all worked.
 */
const probe: ContainerTypeImpl = {
    type: "probe",

    render(): Component {
        return ProbePanel;
    },

    /**
     * The search panel's row for a probe container (ADR 0059), and the reason it exists here is the
     * same as the reason for everything else in this plugin: `ProbeHit.vue` says which claim it tests.
     *
     * Note that no `search` is declared. A probe container has no children worth listing, and the
     * point being tested is the *other* rule — that a row is drawn by whoever declared the hit's type
     * rather than by whoever owns the container being searched. Leaving `search` off means the hits
     * come from the platform's index, under a folder, exactly as a mixed-type result list does.
     */
    renderHit: ProbeHit,

    /**
     * The text projection runs the same two probes the panel does, so a container of this type reads
     * as its result rather than as a description of itself. That makes the isolation claim visible to
     * anything that only ever sees `toText` — the search index and the agent (Note.md §5).
     *
     * The WebSocket probe gets a shorter deadline here than in the UI: nobody is watching a spinner,
     * and textification runs on the indexing path where seconds are expensive.
     */
    async toText(ctx) {
        const [fetchOutcome, webSocketOutcome] = await Promise.all([
            probeExternalFetch(),
            probeExternalWebSocket(2000)
        ]);
        return [
            `Isolation probe: ${ctx.container.value.title.trim() || "Untitled"}`,
            "Development-only test fixture for Note.md §2.4.",
            `external fetch: ${fetchOutcome}`,
            `external websocket: ${webSocketOutcome}`
        ].join("\n");
    }
};

/**
 * The capture fixture (ADR 0028), and the smallest possible implementation of one.
 *
 * `openCapture` on this type means a hit on a probe **inside** a nest opens the nest rather than
 * the probe, and the shell then hands the hit here to be shown in place. What "in place" means for a
 * nest is one line of text, which is enough to assert on and is the whole point of a fixture.
 *
 * The reveal reaches the **mounted component** through a navigator, which is what mail and
 * RocketChat do and is the only version of this that tests anything: see `lib/nests.ts`.
 */
/** The locator the fabricated upstream hit above carries, so `reveal` can tell it from a real one. */
function isProbeUpstream(locator: unknown): boolean {
    return typeof locator === "object" && locator !== null && "probeUpstream" in locator;
}

const nest: ContainerTypeImpl = {
    type: "probe-nest",

    render(): Component {
        return ProbeNest;
    },

    reveal(ctx, hit): boolean {
        // An upstream hit is not a container here and there is nothing to show in place. Saying so
        // is what makes the shell fall back to opening it, which is the contract being fixtured.
        if (isProbeUpstream(hit.locator)) {
            return false;
        }
        return nestFor(ctx)?.show(hit.containerId) ?? false;
    },

    /**
     * An **upstream** answer (ADR 0062), fabricated — including the part that has to be thrown away.
     *
     * The two types that answer this in earnest — a mail account and a RocketChat server — need
     * somebody else's server to exist before they say anything at all, so none of this had a browser
     * test. What it is a fixture for is the rule that cost a reader an afternoon: an upstream is asked
     * about *its* world and answers about all of it, so the things Note has already copied come back
     * alongside the things it has not. Listing those again is how a message somebody had just
     * imported went on being offered as an import for ever.
     *
     * So this returns two and expects one to survive: one naming a container the index has already
     * returned, one that is genuinely elsewhere. `request.already` is what makes the difference
     * tellable, and every real provider does the same comparison with its own notion of identity — a
     * message id, a `Message-ID`, a page id.
     *
     * Fabricated **without a service**, unlike the real ones. A plugin's `searchUpstream` runs in the
     * client and is free to answer from anywhere; what is under test here is the panel, and a fixture
     * that needed a mirror running would test the mirror instead.
     */
    async searchUpstream(ctx, request) {
        /**
         * The echoed hit names a real child, found by looking rather than by reading `already`.
         *
         * That distinction is the whole test. A fixture that built its duplicate *out of* `already`
         * would stop producing one the moment `already` stopped being passed — so the test would go on
         * passing with the deduplication ripped out, which is exactly what it is there to catch.
         */
        const inside = await ctx.containers.children(ctx.containerId, { limit: 20 }).catch(() => ({ items: [] }));
        const echo = inside.items.find((child) => child.type === "probe");
        const here = new Set(request.already.map((hit) => hit.containerId));

        const hits = [
            ...(echo
                ? [
                      {
                          id: `probe-upstream:echo:${request.query}`,
                          containerId: echo.id,
                          type: "probe",
                          title: `${echo.title} (again, from upstream)`,
                          snippet: "Not copied here yet.",
                          locator: { probeUpstream: true }
                      }
                  ]
                : []),
            {
                id: `probe-upstream:new:${request.query}`,
                // Nothing else honest to put here: a hit that is genuinely upstream has no container
                // in this instance, and the nest is what a click that cannot mirror opens.
                containerId: ctx.containerId,
                type: "probe-nest",
                title: `${request.query} upstream`,
                snippet: "Not copied here yet.",
                locator: { probeUpstream: true }
            }
        ];
        return {
            hits: hits.filter((hit) => !here.has(hit.containerId)),
            truncated: false,
            source: "the probe's server"
        };
    },

    /**
     * Deliberately **not** the titles of what is inside it.
     *
     * A real application over a subtree would say more, and this is a fixture: what `toText` says
     * lands in the search index, so a nest that repeated its children's titles would be a third hit
     * for every search a test makes about the two containers it actually seeded.
     */
    async toText(ctx): Promise<string> {
        return `Probe nest: ${ctx.container.value.title.trim() || "Untitled"}`;
    }
};

/**
 * A place with no view, on purpose.
 *
 * No `render`, which is the whole fixture: the shell asks the plugin what to draw, gets nothing, and
 * has to answer for the container itself. `toText` is still here because §5 asks every type for one
 * and a place that cannot say what is in it is not exempt.
 */
const shelf: ContainerTypeImpl = {
    type: "probe-shelf",

    async toText(ctx): Promise<string> {
        const children = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...children.map((child) => child.title)].join("\n");
    }
};

const plugin: NotePlugin = {
    // From the manifest, not repeated: the loader refuses a plugin whose module and manifest disagree.
    id: manifest.id,
    containerTypes: [probe, nest, shelf]
};

export default plugin;
