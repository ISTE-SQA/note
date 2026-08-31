<script setup lang="ts">
import { buildDiagnostics } from "@/lib/diagnostics";
import { copyText } from "@note/ui/lib/clipboard";
import { logger } from "@/lib/logger";
import { desktopBridge } from "@/lib/desktop-update";
import { reachability, reachabilityLabel } from "@/state/reachability";
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import { Check, ClipboardCopy, RefreshCw } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";

/**
 * What this window and this app believe, in one block, with a button that copies it.
 *
 * **This exists because reasoning was not working.** A reconnection fault was diagnosed three times
 * from the outside and answered wrongly three times — each answer plausible, each about something the
 * application itself knew for certain and had no way to say. The half that knows is the main process:
 * invisible from the window, writing to a file on a machine nobody debugging it is sitting at.
 *
 * So the panel is a **report, not a dashboard**. Nothing here is a control and nothing needs
 * interpreting on screen; the whole of it goes on the clipboard in one press, in the order somebody
 * reads a fault in — what the window thinks, what the app thinks, and the app's own log behind both.
 * The text is shown as well as copied, because a panel that claims to have copied something and
 * cannot show it is asking to be trusted twice.
 */

const report = ref<string>("");
const copied = ref(false);
const busy = ref(false);

const isDesktop = computed(() => desktopBridge()?.desktop === true);

async function refresh(): Promise<void> {
    busy.value = true;
    try {
        report.value = await buildDiagnostics();
    } finally {
        busy.value = false;
    }
}

async function copy(): Promise<void> {
    // Rebuilt first: what is copied has to be the state now, not the state when the dialog opened.
    await refresh();
    // Through the shared helper: `navigator.clipboard` is secure-context only and *undefined* rather
    // than denied outside one, which in a desktop app on loopback is a real case.
    if (await copyText(report.value)) {
        copied.value = true;
        setTimeout(() => (copied.value = false), 2_000);
        return;
    }
    // The text is on screen and can be selected, which is why it is on screen.
    logger.warn("could not copy the diagnostics");
}

onMounted(() => void refresh());
</script>

<template>
    <section class="flex flex-col gap-4" data-testid="diagnostics-section">
        <div>
            <h2 class="text-lg font-medium">Diagnostics</h2>
            <p class="mt-1 text-sm text-muted-foreground">
                What this window and this application currently believe about the server, and the last of the
                application's own log. Copy it into a bug report — it is the fastest way to have a connection problem
                understood, and it contains no document contents.
            </p>
        </div>

        <div class="flex items-center gap-2">
            <Button size="sm" :disabled="busy" data-testid="diagnostics-copy" @click="copy">
                <Check v-if="copied" class="size-4" />
                <ClipboardCopy v-else class="size-4" />
                {{ copied ? "Copied" : "Copy report" }}
            </Button>
            <Button size="sm" variant="outline" :disabled="busy" data-testid="diagnostics-refresh" @click="refresh">
                <RefreshCw class="size-4" :class="busy && 'animate-spin'" />
                Refresh
            </Button>
            <span class="text-sm text-muted-foreground" data-testid="diagnostics-reachability">
                {{ reachabilityLabel }}
            </span>
        </div>

        <!--
            Deliberately the raw text rather than a rendering of it. A field this panel forgot to draw
            is a field nobody can see is missing, and the thing being handed over is the text itself.
        -->
        <!--
            A definite height, not `flex-1`. A `ScrollArea` in a box that has only a maximum draws no
            bar and does not scroll — it grows, and here it would grow to the length of four hundred
            log lines and take the settings dialog with it.
        -->
        <ScrollArea class="h-96 rounded-lg border">
            <pre class="p-3 font-mono text-xs whitespace-pre-wrap" data-testid="diagnostics-report">{{
                report || "Reading…"
            }}</pre>
        </ScrollArea>

        <p v-if="!isDesktop" class="text-sm text-muted-foreground">
            In a browser this is the window's half only. The desktop app adds what it knows about the server, its own
            socket and the local copy.
        </p>
        <p v-else-if="reachability === 'offline'" class="text-sm text-muted-foreground">
            This machine cannot reach the server at the moment, which is exactly when this report is worth taking.
        </p>
    </section>
</template>
