<script setup lang="ts">
import { formatBytes } from "@/lib/offline";

/**
 * The four figures of one row of a storage table (ADR 0163) — containers, documents, files, total —
 * as cells of the grid around it. `lit` is the row's hover highlight; `strong` sets the total apart.
 */
defineProps<{
    /** Shown as is; absent leaves the cell empty. */
    containers?: number | undefined;
    documentBytes: number;
    fileBytes: number;
    total: number;
    lit?: boolean;
    strong?: boolean;
}>();

/** Padding rather than a grid gap between cells, so a lit row is one band and not five patches. */
const cell = "px-2 py-1 text-right tabular-nums";
</script>

<template>
    <span :class="[cell, lit && 'bg-accent']" role="cell">{{ containers ?? "" }}</span>
    <span :class="[cell, lit && 'bg-accent']" role="cell">{{ formatBytes(documentBytes) }}</span>
    <span :class="[cell, lit && 'bg-accent']" role="cell">{{ fileBytes > 0 ? formatBytes(fileBytes) : "—" }}</span>
    <span :class="[cell, strong && 'rounded-r font-medium', lit && 'bg-accent']" role="cell">
        {{ formatBytes(total) }}
    </span>
</template>
