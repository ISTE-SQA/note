import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";
import { manifest } from "../manifest";
import ProbeHit from "./views/ProbeHit.vue";
import ProbePanel from "./views/ProbePanel.vue";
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

const plugin: NotePlugin = {
    // From the manifest, not repeated: the loader refuses a plugin whose module and manifest disagree.
    id: manifest.id,
    containerTypes: [probe]
};

export default plugin;
