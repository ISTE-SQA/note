<script setup lang="ts">
import { cellKey, cellText, readGrid, type Grid } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { shallowRef } from "vue";

/**
 * The printable projection (§5) — a plain `<table>`, no controls, no fields.
 *
 * It is the grid and its text and nothing else, which is all a cell holds: the render service mounts
 * this in a browser carrying a render token rather than a session, so anything that needed a second
 * container's document could not be drawn here anyway.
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
                </component>
            </tr>
        </tbody>
    </table>
</template>
