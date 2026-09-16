<script setup lang="ts">
import { cellKey, cellText, readGrid, type Grid } from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { nextTick, ref, shallowRef } from "vue";

/**
 * The printable projection (§5) — a plain `<table>`, no controls, no fields.
 *
 * It is the grid and its text and nothing else, which is all a cell holds: the render service mounts
 * this in a browser carrying a render token rather than a session, so anything that needed a second
 * container's document could not be drawn here anyway.
 *
 * ## `data-export-ready` is not decoration
 *
 * The render service waits for that attribute and screenshots nothing until it appears
 * (`ExportView.whenProjectionReady`). This view never set it, so **exporting a table had never
 * worked**: every attempt spent the readiness timeout and failed with "the container's exportable
 * view never reported itself ready". It went unnoticed because the only caller was a chat message
 * with an embed in it, and until drafts became containers there was no way to put one there.
 *
 * It goes up after the grid has been read *and* painted — `nextTick`, because the attribute and the
 * rows are set in the same tick otherwise and the screenshot can catch the frame before the table.
 *
 * ## `data-export-page="fit"`
 *
 * A table has a size, and a PDF of one is a page that size — not four rows at the top of a sheet of
 * A4, and not a wide grid squeezed into the text column a document is printed at (`ExportView.vue`).
 */
const props = defineProps<{ ctx: ContainerContext }>();

const grid = shallowRef<Grid>();
const ready = ref(false);

void props.ctx.document(props.ctx.containerId).then(async (handle) => {
    await handle.ready;
    grid.value = readGrid(handle.doc);
    await nextTick();
    ready.value = true;
});
</script>

<template>
    <div class="note-table-export-root" :data-export-ready="ready" data-export-page="fit" data-testid="table-export">
        <table
            v-if="grid"
            class="border-collapse [&_td]:border [&_td]:border-border [&_td]:px-[0.6rem] [&_td]:py-[0.3rem] [&_td]:text-left [&_th]:border [&_th]:border-border [&_th]:px-[0.6rem] [&_th]:py-[0.3rem] [&_th]:text-left"
        >
            <!-- The shares somebody arranged, if they did. A picture of a table that laid its columns
                 out differently from the table would be a picture of a different table. -->
            <colgroup v-if="grid.columns.some((column) => column.width !== undefined)">
                <col
                    v-for="column in grid.columns"
                    :key="column.id"
                    :style="{ width: column.width === undefined ? undefined : `${column.width}%` }"
                />
            </colgroup>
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
    </div>
</template>
