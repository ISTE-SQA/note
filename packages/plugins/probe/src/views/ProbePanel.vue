<script setup lang="ts">
import { Button } from "@note/ui/button";
import type { ContainerContext } from "@note/plugin-api";
import { ref } from "vue";
import { probeExternalFetch, probeExternalWebSocket } from "../lib/probes";

/**
 * **This component belongs to a test fixture.** It exists so the end-to-end suite can prove the
 * isolation claims in Note.md §2.4, and the plugin is only ever installed in development.
 *
 * Two things are under test here. The buttons try to reach an external origin and report the
 * outcome into fixed `data-testid` elements — `blocked` is the expected answer under the platform's
 * `connect-src 'self'` CSP. The heading is the style-leak probe: `style.css` paints every `h1` red
 * with `!important`, so inside the shadow root this heading must be `rgb(255, 0, 0)` and the shell's
 * own header, one DOM boundary away, must not be.
 *
 * Nothing here is allowed to throw. A plugin whose probe explodes must still render its panel —
 * otherwise a failing isolation test looks like a blank page instead of a failing assertion.
 */
const props = defineProps<{ ctx: ContainerContext }>();

/** The initial text is deliberately not `blocked`, so a probe that never ran cannot read as a pass. */
const notRun = "not run";

const fetchResult = ref(notRun);
const wsResult = ref(notRun);
const fetchRunning = ref(false);
const wsRunning = ref(false);

// A probe can outlive its panel (the WebSocket attempt waits for a timeout); results that arrive
// after the instance is gone are dropped rather than written into a detached component.
let disposed = false;
props.ctx.onDispose(() => {
    disposed = true;
});

async function runFetchProbe(): Promise<void> {
    if (fetchRunning.value) {
        return;
    }
    fetchRunning.value = true;
    fetchResult.value = "running";
    try {
        const outcome = await probeExternalFetch();
        if (!disposed) {
            fetchResult.value = outcome;
        }
    } catch (error) {
        // `probeExternalFetch` catches its own failures; this is the belt to that pair of braces.
        props.ctx.log.warn("external fetch probe failed unexpectedly", { error: String(error) });
        fetchResult.value = "probe error";
    } finally {
        fetchRunning.value = false;
    }
}

async function runWebSocketProbe(): Promise<void> {
    if (wsRunning.value) {
        return;
    }
    wsRunning.value = true;
    wsResult.value = "running";
    try {
        const outcome = await probeExternalWebSocket();
        if (!disposed) {
            wsResult.value = outcome;
        }
    } catch (error) {
        props.ctx.log.warn("external websocket probe failed unexpectedly", { error: String(error) });
        wsResult.value = "probe error";
    } finally {
        wsRunning.value = false;
    }
}
</script>

<template>
    <div class="probe" data-testid="probe-panel">
        <h1 class="probe-heading" data-testid="probe-heading">Isolation probe</h1>
        <p class="probe-lead">
            A development-only fixture. Both buttons try to reach an external origin; under the platform's content
            security policy both must report <code>blocked</code>.
        </p>

        <!--
            The button labels are part of the fixture's contract too: `e2e/plugins.spec.ts` finds them
            by accessible name, so they are worded for the test rather than for a user who will never
            see this panel outside development.
        -->
        <div class="probe-row">
            <Button variant="outline" size="sm" type="button" data-testid="run-external-fetch" @click="runFetchProbe">
                Try external fetch
            </Button>
            <span class="probe-result" data-testid="external-fetch-result">{{ fetchResult }}</span>
        </div>

        <div class="probe-row">
            <Button variant="outline" size="sm" type="button" data-testid="run-external-ws" @click="runWebSocketProbe">
                Try external WebSocket
            </Button>
            <span class="probe-result" data-testid="external-ws-result">{{ wsResult }}</span>
        </div>
    </div>
</template>
