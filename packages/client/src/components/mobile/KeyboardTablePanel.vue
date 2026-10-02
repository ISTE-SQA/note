<script setup lang="ts">
import { cn } from "@note/ui/lib/utils";
import { computed, ref } from "vue";

/**
 * A table's size from the keyboard's place (`MobileKeyboardBar.vue`): a grid of cells, the way a word
 * processor's table button is one, where the cell pressed is the table's far corner.
 *
 * A finger has no hover, so the grid answers the press itself: put a finger down and the size follows
 * it across the grid, and lifting it makes that table. A tap is the same thing with no travel. The
 * first row is drawn as the header, because the table it makes has one.
 *
 * The grid stops at what fits a phone's panel; a table is grown afterwards like any other, and the
 * table itself takes up to 50 × 20 (`requestedSize` in the table plugin).
 */

const ROWS = 8;
const COLUMNS = 6;

const emit = defineEmits<{ pick: [rows: number, columns: number] }>();

/** The size under the finger, or the one last pointed at; 3 × 3 — the default — before anything is. */
const size = ref({ rows: 3, columns: 3 });
const pressing = ref(false);

const label = computed(() => `${size.value.rows} × ${size.value.columns}`);

function cellAt(event: PointerEvent): { rows: number; columns: number } | undefined {
    // Read from the point rather than `event.target`: a captured pointer keeps reporting the cell it
    // started on, and a finger moves off the grid's edge while it is still choosing.
    const grid = event.currentTarget as HTMLElement;
    const box = grid.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) {
        return undefined;
    }
    const column = Math.floor(((event.clientX - box.left) / box.width) * COLUMNS);
    const row = Math.floor(((event.clientY - box.top) / box.height) * ROWS);
    return {
        rows: Math.min(ROWS, Math.max(1, row + 1)),
        columns: Math.min(COLUMNS, Math.max(1, column + 1))
    };
}

function down(event: PointerEvent): void {
    const cell = cellAt(event);
    if (!cell) {
        return;
    }
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    pressing.value = true;
    size.value = cell;
}

function move(event: PointerEvent): void {
    const cell = pressing.value ? cellAt(event) : undefined;
    if (cell) {
        size.value = cell;
    }
}

function up(event: PointerEvent): void {
    if (!pressing.value) {
        return;
    }
    pressing.value = false;
    const cell = cellAt(event) ?? size.value;
    size.value = cell;
    emit("pick", cell.rows, cell.columns);
}

function cancel(): void {
    pressing.value = false;
}

/** A cell activated without a pointer — a keyboard or a screen reader. The pointer's own click is ignored. */
function activate(event: MouseEvent, rows: number, columns: number): void {
    if (event.detail === 0) {
        size.value = { rows, columns };
        emit("pick", rows, columns);
    }
}

const cells = Array.from({ length: ROWS * COLUMNS }, (_, index) => ({
    row: Math.floor(index / COLUMNS) + 1,
    column: (index % COLUMNS) + 1
}));
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col px-4 pt-2 pb-3" data-testid="keyboard-table-panel">
        <div class="flex h-8 shrink-0 items-center justify-between text-[0.875rem]">
            <span class="text-muted-foreground">{{ pressing ? "Release to insert" : "Tap or drag to choose" }}</span>
            <span class="font-medium tabular-nums" data-testid="keyboard-table-size">{{ label }}</span>
        </div>
        <div
            class="grid min-h-0 flex-1 touch-none grid-cols-6 grid-rows-8 gap-1 select-none"
            role="grid"
            aria-label="Table size"
            @mousedown.prevent
            @pointerdown="down"
            @pointermove="move"
            @pointerup="up"
            @pointercancel="cancel"
        >
            <button
                v-for="cell in cells"
                :key="`${cell.row}-${cell.column}`"
                type="button"
                :class="
                    cn(
                        'rounded-sm border transition-colors outline-none [-webkit-tap-highlight-color:transparent] focus-visible:ring-3 focus-visible:ring-ring/50',
                        cell.row <= size.rows && cell.column <= size.columns
                            ? cell.row === 1
                                ? 'border-brand bg-brand/40'
                                : 'border-brand bg-brand/20'
                            : cell.row === 1
                              ? 'bg-muted'
                              : 'bg-background'
                    )
                "
                :aria-label="`${cell.row} by ${cell.column}`"
                :data-cell="`${cell.row}x${cell.column}`"
                @click="activate($event, cell.row, cell.column)"
            />
        </div>
    </div>
</template>
