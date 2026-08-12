<script setup lang="ts">
import TableCell from "./TableCell.vue";
import {
    addCellEmbed,
    addColumn,
    addRow,
    cellKey,
    initialise,
    moveColumn,
    moveRow,
    removeColumn,
    removeRow,
    setAlign,
    setHeaderRow,
    type CellAlign,
    type Grid
} from "./model";
import { bindGrid } from "./useGrid";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { computed, onBeforeUnmount, ref, shallowRef, watchEffect } from "vue";

/**
 * The table container (`Note.md` §7.1), edited as a grid.
 *
 * Everything a person does here is a structural operation on the CRDT — insert a column, delete a
 * row, type in one cell — never a rewrite of a line of text. That is what makes concurrent editing
 * work cell by cell, and what makes row and column controls possible at all: "delete this column" is
 * one call, not a regex over every line of a block of markdown.
 *
 * Rows and columns each get one grip, opening the same menu. Five buttons stacked in the row gutter
 * was the first attempt and it made every hovered row four times its own height; a grip is one line
 * tall whatever is behind it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const handle = shallowRef<DocumentHandle>();
const grid = shallowRef<Grid>();
let release: (() => void) | undefined;

const hoverRow = ref<string | null>(null);
const hoverColumn = ref<string | null>(null);

/**
 * The open menu, with the screen coordinates to draw it at.
 *
 * Fixed rather than absolute: the grid scrolls horizontally, and a menu positioned inside the scroll
 * container is clipped by it — the bottom of the list, "Delete column" included, is simply not there.
 * Anchoring to the grip's rect in viewport space escapes the clip.
 */
const menu = ref<{ kind: "row" | "column"; id: string; index: number; x: number; y: number } | null>(null);

const editable = computed(() => props.ctx.permission.value === "edit" || props.ctx.permission.value === "admin");
const columns = computed(() => grid.value?.columns ?? []);
const rows = computed(() => grid.value?.rows ?? []);
const headerRow = computed(() => grid.value?.headerRow ?? true);

void props.ctx.document(props.ctx.containerId).then(async (value) => {
    await value.ready;
    // A container that has just been created has an empty document. Filling it here rather than at
    // creation keeps the two paths — "the shell made one" and "the importer made one" — identical.
    initialise(value.doc);
    handle.value = value;
    const bound = bindGrid(value);
    release = bound.dispose;
    watchEffect(() => {
        grid.value = bound.grid.value;
    });
});

onBeforeUnmount(() => release?.());

function doc() {
    return handle.value!.doc;
}

function blocks(rowId: string, columnId: string) {
    return grid.value?.cells[cellKey(rowId, columnId)] ?? [];
}

function openMenu(kind: "row" | "column", id: string, index: number, event: MouseEvent): void {
    if (menu.value?.kind === kind && menu.value.id === id) {
        menu.value = null;
        return;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menu.value = { kind, id, index, x: rect.left, y: rect.bottom + 2 };
}

/** Any click outside closes it, which is what every other menu on the page does. */
function onPointerDown(event: MouseEvent): void {
    if (!(event.target as HTMLElement | null)?.closest?.(".note-table-menu, .note-table-grip")) {
        menu.value = null;
    }
}
document.addEventListener("mousedown", onPointerDown, true);
onBeforeUnmount(() => document.removeEventListener("mousedown", onPointerDown, true));

type OpenMenu = NonNullable<typeof menu.value>;

/**
 * Runs a menu action against the menu that was open, then closes it.
 *
 * The action is handed the menu rather than reading it: closing first is what keeps a `confirm`
 * dialog from being raised behind the popup, and an action that reached for `menu.value` afterwards
 * would find the null this just wrote.
 */
function run(action: (open: OpenMenu) => unknown): void {
    const open = menu.value;
    menu.value = null;
    if (open) {
        void Promise.resolve(action(open));
    }
}

async function confirmRemove(kind: "row" | "column", id: string, index: number): Promise<void> {
    const total = kind === "row" ? rows.value.length : columns.value.length;
    // The last one is not worth a dialog — an empty table is not a destructive outcome — but any
    // other delete takes content with it.
    if (total <= 1 || (await props.ctx.ui.confirm(`Delete ${kind} ${index + 1}?`))) {
        if (kind === "row") {
            removeRow(doc(), id);
        } else {
            removeColumn(doc(), id);
        }
    }
}

async function embedInto(rowId: string, columnId: string): Promise<void> {
    const containerId = await props.ctx.ui.pickContainer({ title: "Embed in this cell" });
    if (containerId) {
        addCellEmbed(doc(), rowId, columnId, containerId);
    }
}

const ALIGNMENTS: { value: CellAlign; label: string }[] = [
    { value: "left", label: "Left" },
    { value: "center", label: "Centre" },
    { value: "right", label: "Right" }
];

const menuColumn = computed(() =>
    menu.value?.kind === "column" ? columns.value.find((column) => column.id === menu.value?.id) : undefined
);
</script>

<template>
    <div v-if="!grid" class="note-table-loading">Opening…</div>

    <div v-else class="note-table" :class="{ 'note-table-readonly': !editable }">
        <div class="note-table-scroll">
            <table>
                <thead v-if="editable">
                    <tr>
                        <th class="note-table-corner"></th>
                        <th
                            v-for="(column, index) in columns"
                            :key="column.id"
                            class="note-table-colgrip"
                            @mouseenter="hoverColumn = column.id"
                            @mouseleave="hoverColumn = null"
                        >
                            <button
                                type="button"
                                class="note-table-grip"
                                :class="{
                                    'note-table-active':
                                        hoverColumn === column.id || (menu?.kind === 'column' && menu.id === column.id)
                                }"
                                :title="`Column ${index + 1}`"
                                @click="openMenu('column', column.id, index, $event)"
                            >
                                ⋯
                            </button>
                        </th>
                        <th class="note-table-add">
                            <button type="button" title="Add a column" @click="addColumn(doc())">+</button>
                        </th>
                    </tr>
                </thead>

                <tbody>
                    <tr
                        v-for="(row, rowIndex) in rows"
                        :key="row.id"
                        @mouseenter="hoverRow = row.id"
                        @mouseleave="hoverRow = null"
                    >
                        <td v-if="editable" class="note-table-rowgrip">
                            <button
                                type="button"
                                class="note-table-grip"
                                :class="{
                                    'note-table-active':
                                        hoverRow === row.id || (menu?.kind === 'row' && menu.id === row.id)
                                }"
                                :title="`Row ${rowIndex + 1}`"
                                @click="openMenu('row', row.id, rowIndex, $event)"
                            >
                                ⋮
                            </button>
                        </td>

                        <td
                            v-for="column in columns"
                            :key="column.id"
                            :class="{
                                'note-table-head': headerRow && rowIndex === 0,
                                'note-table-hot': hoverColumn === column.id
                            }"
                        >
                            <TableCell
                                :ctx="ctx"
                                :doc="doc()"
                                :row-id="row.id"
                                :column-id="column.id"
                                :blocks="blocks(row.id, column.id)"
                                :align="column.align"
                                :header="headerRow && rowIndex === 0"
                                :editable="editable"
                            />
                            <button
                                v-if="editable"
                                class="note-table-embed-add"
                                type="button"
                                title="Embed a container in this cell"
                                @click="embedInto(row.id, column.id)"
                            >
                                ⊞
                            </button>
                        </td>

                        <td v-if="editable" class="note-table-pad"></td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div v-if="editable" class="note-table-footer">
            <button type="button" @click="addRow(doc())">+ Row</button>
            <label>
                <input type="checkbox" :checked="headerRow" @change="setHeaderRow(doc(), !headerRow)" />
                Header row
            </label>
            <span class="note-table-size">{{ rows.length }} × {{ columns.length }}</span>
        </div>

        <!-- One menu for both axes; the labels are the only difference. -->
        <div v-if="menu" class="note-table-menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }">
            <template v-if="menu.kind === 'row'">
                <button type="button" @click="run((open) => addRow(doc(), open.index))">Insert above</button>
                <button type="button" @click="run((open) => addRow(doc(), open.index + 1))">Insert below</button>
                <button
                    type="button"
                    :disabled="menu.index === 0"
                    @click="run((open) => moveRow(doc(), open.index, open.index - 1))"
                >
                    Move up
                </button>
                <button
                    type="button"
                    :disabled="menu.index === rows.length - 1"
                    @click="run((open) => moveRow(doc(), open.index, open.index + 1))"
                >
                    Move down
                </button>
                <div class="note-table-menu-sep"></div>
                <button
                    type="button"
                    class="note-table-menu-danger"
                    @click="run((open) => confirmRemove('row', open.id, open.index))"
                >
                    Delete row
                </button>
            </template>

            <template v-else>
                <button type="button" @click="run((open) => addColumn(doc(), open.index))">Insert left</button>
                <button type="button" @click="run((open) => addColumn(doc(), open.index + 1))">Insert right</button>
                <button
                    type="button"
                    :disabled="menu.index === 0"
                    @click="run((open) => moveColumn(doc(), open.index, open.index - 1))"
                >
                    Move left
                </button>
                <button
                    type="button"
                    :disabled="menu.index === columns.length - 1"
                    @click="run((open) => moveColumn(doc(), open.index, open.index + 1))"
                >
                    Move right
                </button>
                <div class="note-table-menu-sep"></div>
                <button
                    v-for="option in ALIGNMENTS"
                    :key="option.value"
                    type="button"
                    :class="{ 'note-table-menu-on': (menuColumn?.align ?? 'left') === option.value }"
                    @click="run((open) => setAlign(doc(), open.id, option.value))"
                >
                    {{ option.label }}
                </button>
                <div class="note-table-menu-sep"></div>
                <button
                    type="button"
                    class="note-table-menu-danger"
                    @click="run((open) => confirmRemove('column', open.id, open.index))"
                >
                    Delete column
                </button>
            </template>
        </div>
    </div>
</template>
