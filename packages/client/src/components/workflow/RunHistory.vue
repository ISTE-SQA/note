<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import type { WorkflowRun } from "@note/protocol";
import { computed } from "vue";
import RelativeTime from "@/components/RelativeTime.vue";

/**
 * What has happened (ADR 0037: runs store "inputs, per-node outcomes, operation calls and errors").
 *
 * Selecting a run **replays it onto the canvas** rather than drawing a second picture of the graph:
 * each box takes a ring and its own summary, so "why did it not file the mail" is answered by looking
 * at the shape you already know. This list is therefore deliberately thin — a row per run, and the
 * detail lives on the boxes.
 *
 * `analyze`'s reasoning is not here and cannot be: the runner never puts it on a port, so there is
 * nothing stored to show. That is ADR 0037's line between record and transcript.
 */

const props = defineProps<{ runs: readonly WorkflowRun[]; selectedId?: string }>();
const emit = defineEmits<{ select: [runId: string | undefined] }>();

const tone = (state: WorkflowRun["state"]): string => {
    switch (state) {
        case "done":
            return "text-chart-2";
        case "error":
            return "text-destructive";
        case "awaiting":
            return "text-chart-3";
        case "cancelled":
            return "text-muted-foreground";
        default:
            return "text-brand";
    }
};

const wording = (state: WorkflowRun["state"]): string => {
    switch (state) {
        case "done":
            return "finished";
        case "error":
            return "failed";
        case "awaiting":
            return "waiting for you";
        case "cancelled":
            return "cancelled";
        default:
            return "running";
    }
};

const empty = computed(() => props.runs.length === 0);
</script>

<template>
    <ScrollArea class="h-full min-h-0">
        <div class="p-2">
            <p v-if="empty" class="text-muted-foreground p-2 text-sm">
                Nothing has run yet. Press Run, or turn the workflow on and wait for its trigger.
            </p>

            <button
                v-for="run in runs"
                :key="run.id"
                type="button"
                class="hover:bg-accent hover:text-accent-foreground flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left"
                :class="run.id === selectedId ? 'bg-accent text-accent-foreground' : ''"
                :data-testid="`workflow-run-${run.id}`"
                @click="emit('select', run.id === selectedId ? undefined : run.id)"
            >
                <span class="flex items-baseline justify-between gap-2">
                    <span class="truncate text-sm">{{ run.trigger.label }}</span>
                    <RelativeTime :value="run.startedAt" class="text-muted-foreground shrink-0 text-xs" />
                </span>
                <span class="text-xs" :class="tone(run.state)">{{ wording(run.state) }}</span>
                <span v-if="run.error" class="text-muted-foreground line-clamp-2 text-xs">{{ run.error }}</span>
            </button>
        </div>
    </ScrollArea>
</template>
