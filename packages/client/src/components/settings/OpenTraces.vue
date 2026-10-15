<script setup lang="ts">
import { Button } from "@note/ui/button";
import { clearOpenTraces, openTraces, type OpenTrace } from "@/lib/open-trace";
import { runningOnAndroid, saveFileNatively } from "@/lib/window-controls";
import { computed, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The timelines of the last notifications opened (`lib/open-trace.ts`), to copy out and send.
 *
 * Each row says how long the open took and which step the most time went to — the gap before the
 * slowest mark — which is usually enough to tell a slow network from a slow screen. The whole set,
 * with every mark and the slowest requests, is what Copy and Download hand over.
 */

const traces = ref<OpenTrace[]>(openTraces());

function reload(): void {
    traces.value = openTraces();
}

/** The step the most time was spent waiting for: the mark with the longest gap before it. */
function slowestStep(trace: OpenTrace): { name: string; ms: number } | undefined {
    let slowest: { name: string; ms: number } | undefined;
    for (let index = 1; index < trace.marks.length; index += 1) {
        const gap = trace.marks[index]!.ms - trace.marks[index - 1]!.ms;
        if (!slowest || gap > slowest.ms) {
            slowest = { name: trace.marks[index]!.name, ms: gap };
        }
    }
    return slowest;
}

const rows = computed(() =>
    traces.value.slice(0, 8).map((trace) => ({
        trace,
        when: new Date(trace.startedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" }),
        seconds: ((trace.totalMs ?? 0) / 1000).toFixed(1),
        slowest: slowestStep(trace)
    }))
);

function exported(): string {
    return JSON.stringify(
        { exportedAt: new Date().toISOString(), userAgent: navigator.userAgent, traces: openTraces() },
        null,
        2
    );
}

async function copy(): Promise<void> {
    try {
        await navigator.clipboard.writeText(exported());
        toast.success(`Copied ${traces.value.length} timelines`);
    } catch (error) {
        toast.error("Could not copy", { description: error instanceof Error ? error.message : String(error) });
    }
}

function download(): void {
    const name = `note-notification-opens-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json`;
    if (runningOnAndroid()) {
        // A `blob:` link does nothing in the app's WebView (reported 2026-10-15), so the app writes it.
        const saved = saveFileNatively(name, "application/json", exported());
        if (saved) {
            toast.success("Saved to Downloads", { description: saved });
        } else {
            toast.error("Could not download", {
                description:
                    saved === null ? "The app could not write to Downloads." : "This app version cannot; use Copy."
            });
        }
        return;
    }
    const url = URL.createObjectURL(new Blob([exported()], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function clear(): void {
    clearOpenTraces();
    reload();
}
</script>

<template>
    <div class="flex flex-col gap-2 rounded-lg border p-3" data-testid="open-traces">
        <div class="flex items-center gap-2">
            <h3 class="flex-1 text-sm font-medium">Opening notifications</h3>
            <Button variant="ghost" size="sm" @click="reload">Refresh</Button>
        </div>
        <p class="text-xs text-muted-foreground">
            How long the last notifications you opened took, step by step. Copy them out to report a slow one.
        </p>
        <p v-if="rows.length === 0" class="text-xs text-muted-foreground">Nothing recorded yet.</p>
        <ul v-else class="flex flex-col gap-1 text-xs">
            <li v-for="row in rows" :key="row.trace.startedAt" class="flex flex-wrap gap-x-2 tabular-nums">
                <span class="text-muted-foreground">{{ row.when }}</span>
                <span class="font-medium">{{ row.seconds }} s</span>
                <span class="text-muted-foreground">{{ row.trace.outcome }}</span>
                <span v-if="row.slowest" class="min-w-0 truncate">
                    slowest: {{ row.slowest.name }} ({{ (row.slowest.ms / 1000).toFixed(1) }} s)
                </span>
            </li>
        </ul>
        <div class="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" :disabled="traces.length === 0" @click="copy">Copy</Button>
            <Button size="sm" variant="outline" :disabled="traces.length === 0" @click="download">Download</Button>
            <Button size="sm" variant="ghost" :disabled="traces.length === 0" @click="clear">Clear</Button>
        </div>
    </div>
</template>
