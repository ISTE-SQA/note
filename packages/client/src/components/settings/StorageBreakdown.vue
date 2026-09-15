<script setup lang="ts">
import { containerIcon } from "@/components/sidebar/icons";
import { formatBytes } from "@/lib/offline";
import { barSegments, restKey, totalOf, type StorageSegment } from "@/lib/storage";
import { Box, ChevronDown, ChevronRight, Puzzle, Trash2 } from "@lucide/vue";
import { computed, ref, type Component } from "vue";

/**
 * One account's storage as a bar and a table (ADR 0163): the bar for proportion at a glance, the
 * table for the numbers — and for identity, because three of the palette's light-mode colours fall
 * under 3:1 against the dialog, so a colour is never the only thing that says which type a mark is.
 *
 * The bar is a part-to-whole: one stacked bar, horizontal because type names are long, with a 2px
 * gap between marks. Hovering a mark or a row names it above the bar; both are the same state.
 */

const props = defineProps<{
    segments: StorageSegment[];
    /** Type → palette slot, shared between the server's chart and this machine's. */
    slots: ReadonlyMap<string, number>;
    testid: string;
}>();

/**
 * The validated categorical palette, light and dark, as literal class strings — a Tailwind class
 * built by interpolation is never emitted. Validated against the dialog's own surfaces (white, and
 * `--background` in dark), in this order, which is what keeps adjacent marks apart for the
 * colour-blind.
 */
const fills = [
    "bg-[#2a78d6] dark:bg-[#3987e5]",
    "bg-[#eb6834] dark:bg-[#d95926]",
    "bg-[#1baf7a] dark:bg-[#199e70]",
    "bg-[#eda100] dark:bg-[#c98500]",
    "bg-[#e87ba4] dark:bg-[#d55181]",
    "bg-[#008300] dark:bg-[#008300]",
    "bg-[#4a3aa7] dark:bg-[#9085e9]",
    "bg-[#e34948] dark:bg-[#e66767]"
];
const neutral = "bg-muted-foreground/35";

const fillOf = (slot: number | undefined): string => (slot === undefined ? neutral : fills[slot]!);

const total = computed(() => props.segments.reduce((sum, segment) => sum + totalOf(segment), 0));
const bar = computed(() => barSegments(props.segments, props.slots));

type Row = StorageSegment & { slot?: number };

/** Coloured types in slot order — the bar's order — then everything else, largest first. */
const rows = computed<Row[]>(() => {
    const slotOf = (segment: StorageSegment) =>
        segment.type !== undefined ? props.slots.get(segment.type) : undefined;
    return [...props.segments]
        .map((segment) => ({ ...segment, slot: slotOf(segment) }))
        .sort((a, b) =>
            a.slot !== undefined && b.slot !== undefined
                ? a.slot - b.slot
                : a.slot !== undefined
                  ? -1
                  : b.slot !== undefined
                    ? 1
                    : totalOf(b) - totalOf(a)
        );
});

/**
 * The uncoloured rows, behind a toggle. The server's answer on a lived-in account has thirty-odd
 * types, and a table that long buries the eight the bar is about — so the grey segment gets one
 * summary row, and the rows it is made of open under it on request.
 */
const coloured = computed(() => rows.value.filter((row) => row.slot !== undefined));
const uncoloured = computed(() => rows.value.filter((row) => row.slot === undefined));
const restTotal = computed(() => ({
    documentBytes: uncoloured.value.reduce((sum, row) => sum + row.documentBytes, 0),
    fileBytes: uncoloured.value.reduce((sum, row) => sum + row.fileBytes, 0)
}));
const showRest = ref(false);
/** A short tail is shown as it is: a toggle that opens onto two rows costs more than the rows. */
const collapsible = computed(() => uncoloured.value.length > 3);

const hovered = ref<string | undefined>(undefined);

/** A row is lit when it is the hovered one, or when the folded segment it went into is. */
function lit(row: Row): boolean {
    return hovered.value === row.key || (hovered.value === restKey && row.slot === undefined);
}

const readout = computed(() => {
    const key = hovered.value;
    const shown =
        key === undefined
            ? undefined
            : (bar.value.find((one) => one.key === key) ?? props.segments.find((one) => one.key === key));
    if (!shown || total.value === 0) {
        return undefined;
    }
    const share = (totalOf(shown) / total.value) * 100;
    return `${shown.label} — ${formatBytes(totalOf(shown))} · ${share < 1 ? "under 1" : Math.round(share)}%`;
});

function iconOf(segment: StorageSegment): Component {
    if (segment.type !== undefined) {
        return containerIcon({ type: segment.type, icon: null });
    }
    return segment.key === "trash" ? Trash2 : segment.key === "code" ? Puzzle : Box;
}

const hasContainers = computed(() => props.segments.some((segment) => segment.containers !== undefined));

/** Padding rather than a grid gap between cells, so a lit row is one band and not five patches. */
const cell = "px-2 py-1 text-right tabular-nums";
</script>

<template>
    <div class="flex flex-col gap-3" :data-testid="testid">
        <template v-if="total > 0">
            <!-- What is under the pointer, in words. Reserved height, so hovering does not move the bar. -->
            <p class="h-4 text-xs text-muted-foreground tabular-nums" :data-testid="`${testid}-readout`">
                {{ readout ?? "" }}
            </p>
            <div
                class="flex h-3 w-full gap-[2px] overflow-hidden rounded"
                role="img"
                :aria-label="`${formatBytes(total)} in total, by type — the table below has each figure`"
                @mouseleave="hovered = undefined"
            >
                <div
                    v-for="segment in bar"
                    :key="segment.key"
                    class="h-full min-w-[3px] transition-opacity"
                    :class="[fillOf(segment.slot), hovered !== undefined && hovered !== segment.key && 'opacity-40']"
                    :style="{ flexGrow: totalOf(segment), flexBasis: 0 }"
                    :data-key="segment.key"
                    :data-testid="`${testid}-segment`"
                    @mouseenter="hovered = segment.key"
                />
            </div>
        </template>

        <div class="-mx-2 grid grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] text-xs" role="table">
            <div class="contents text-muted-foreground" role="row">
                <span class="px-2 py-1" role="columnheader">Type</span>
                <span class="px-2 py-1 text-right" role="columnheader">{{ hasContainers ? "Containers" : "" }}</span>
                <span class="px-2 py-1 text-right" role="columnheader">Documents</span>
                <span class="px-2 py-1 text-right" role="columnheader">Files</span>
                <span class="px-2 py-1 text-right" role="columnheader">Total</span>
            </div>

            <template v-for="row in [...coloured, ...(collapsible ? [] : uncoloured)]" :key="row.key">
                <div
                    class="contents"
                    role="row"
                    :data-key="row.key"
                    :data-testid="`${testid}-row`"
                    @mouseenter="hovered = row.slot === undefined ? restKey : row.key"
                    @mouseleave="hovered = undefined"
                >
                    <span
                        class="flex min-w-0 items-center gap-2 rounded-l px-2 py-1"
                        :class="lit(row) && 'bg-accent'"
                        role="cell"
                    >
                        <span class="size-2.5 shrink-0 rounded-sm" :class="fillOf(row.slot)" />
                        <component :is="iconOf(row)" class="size-3.5 shrink-0 text-muted-foreground" />
                        <span class="truncate">{{ row.label }}</span>
                    </span>
                    <span :class="[cell, lit(row) && 'bg-accent']" role="cell">{{ row.containers ?? "" }}</span>
                    <span :class="[cell, lit(row) && 'bg-accent']" role="cell">
                        {{ formatBytes(row.documentBytes) }}
                    </span>
                    <span :class="[cell, lit(row) && 'bg-accent']" role="cell">
                        {{ row.fileBytes > 0 ? formatBytes(row.fileBytes) : "—" }}
                    </span>
                    <span :class="[cell, 'rounded-r font-medium', lit(row) && 'bg-accent']" role="cell">
                        {{ formatBytes(totalOf(row)) }}
                    </span>
                </div>
            </template>

            <!-- The grey segment's own row, which opens onto what it is made of. -->
            <template v-if="collapsible">
                <div
                    class="contents"
                    role="row"
                    :data-testid="`${testid}-rest`"
                    @mouseenter="hovered = restKey"
                    @mouseleave="hovered = undefined"
                >
                    <button
                        type="button"
                        class="flex min-w-0 items-center gap-2 rounded-l px-2 py-1 text-left"
                        :class="hovered === restKey && 'bg-accent'"
                        :aria-expanded="showRest"
                        :data-testid="`${testid}-rest-toggle`"
                        @click="showRest = !showRest"
                    >
                        <span class="size-2.5 shrink-0 rounded-sm" :class="neutral" />
                        <component :is="showRest ? ChevronDown : ChevronRight" class="size-3.5 shrink-0" />
                        <span class="truncate">Everything else · {{ uncoloured.length }}</span>
                    </button>
                    <span :class="[cell, hovered === restKey && 'bg-accent']" role="cell" />
                    <span :class="[cell, hovered === restKey && 'bg-accent']" role="cell">
                        {{ formatBytes(restTotal.documentBytes) }}
                    </span>
                    <span :class="[cell, hovered === restKey && 'bg-accent']" role="cell">
                        {{ restTotal.fileBytes > 0 ? formatBytes(restTotal.fileBytes) : "—" }}
                    </span>
                    <span :class="[cell, 'rounded-r font-medium', hovered === restKey && 'bg-accent']" role="cell">
                        {{ formatBytes(totalOf(restTotal)) }}
                    </span>
                </div>
                <template v-if="showRest">
                    <div
                        v-for="row in uncoloured"
                        :key="row.key"
                        class="contents text-muted-foreground"
                        role="row"
                        :data-key="row.key"
                        :data-testid="`${testid}-row`"
                    >
                        <span class="flex min-w-0 items-center gap-2 py-1 pr-2 pl-[2.375rem]" role="cell">
                            <component :is="iconOf(row)" class="size-3.5 shrink-0" />
                            <span class="truncate">{{ row.label }}</span>
                        </span>
                        <span :class="cell" role="cell">{{ row.containers ?? "" }}</span>
                        <span :class="cell" role="cell">{{ formatBytes(row.documentBytes) }}</span>
                        <span :class="cell" role="cell">{{
                            row.fileBytes > 0 ? formatBytes(row.fileBytes) : "—"
                        }}</span>
                        <span :class="cell" role="cell">{{ formatBytes(totalOf(row)) }}</span>
                    </div>
                </template>
            </template>
        </div>
    </div>
</template>
