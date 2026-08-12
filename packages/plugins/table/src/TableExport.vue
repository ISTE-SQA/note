<script setup lang="ts">
import { cellKey, cellText, readGrid, type Grid } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { shallowRef } from "vue";

/**
 * The printable projection (§5) — a plain `<table>`, no controls, no fields.
 *
 * Embedded containers are named rather than rendered: the render service mounts this in a browser
 * that holds a render token and not a session, so it cannot open another container's document. A
 * table that silently dropped its embeds would be worse than one that says what is there.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const grid = shallowRef<Grid>();
void props.ctx.document(props.ctx.containerId).then(async (handle) => {
    await handle.ready;
    grid.value = readGrid(handle.doc);
});
</script>

<template>
    <table v-if="grid" class="note-table-export">
        <tbody>
            <tr v-for="(row, rowIndex) in grid.rows" :key="row.id">
                <component
                    :is="grid.headerRow && rowIndex === 0 ? 'th' : 'td'"
                    v-for="column in grid.columns"
                    :key="column.id"
                    :style="{ textAlign: column.align ?? 'left' }"
                >
                    {{ cellText(grid.cells[cellKey(row.id, column.id)]) }}
                    <template v-for="block in grid.cells[cellKey(row.id, column.id)] ?? []" :key="block.id">
                        <span v-if="block.kind === 'embed'" class="note-table-export-embed">
                            [embedded container]
                        </span>
                    </template>
                </component>
            </tr>
        </tbody>
    </table>
</template>
