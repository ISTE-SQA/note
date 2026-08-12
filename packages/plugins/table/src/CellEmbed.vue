<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * A container inside a cell.
 *
 * The mount is the shell's (`ui.embed`), so a table can hold a diagram, a document or another table
 * without knowing that any of those plugins exist. The disposer is kept and called on unmount — an
 * embed that is not torn down leaks a container instance and its CRDT subscription every time a row
 * is deleted.
 */
const props = defineProps<{ ctx: ContainerContext; containerId: string }>();

const host = ref<HTMLDivElement>();
let dispose: (() => void) | undefined;

onMounted(async () => {
    if (!host.value) {
        return;
    }
    try {
        dispose = await props.ctx.ui.embed(props.containerId, host.value, { mode: "embed" });
    } catch {
        if (host.value) {
            host.value.textContent = "This container could not be loaded.";
            host.value.className = "note-table-embed-failed";
        }
    }
});

onBeforeUnmount(() => {
    dispose?.();
    dispose = undefined;
});
</script>

<template>
    <div ref="host"></div>
</template>
