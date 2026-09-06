<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import { containersById, loadMoreChildren, type TreeScope } from "@/state/containers";
import ContainerRow from "./ContainerRow.vue";
import { ROW_HEIGHT, type FlatRow } from "./flatten";
import { publishRows } from "./selection";

/**
 * A window over a flat list of tree rows — the virtualisation, and nothing else.
 *
 * It was `ContainerTree`'s until the sidebar grew a second and a third tree (§6.2). All three have the
 * same problem and it is the one `flatten.ts` describes: a level with eight thousand things in it must
 * not mount eight thousand components before the first row can be painted. A favourite is now
 * expandable, so "the favourites are only ever a handful of rows" stopped being true the moment
 * somebody pinned a folder.
 *
 * What stayed behind in each section is what genuinely differs: what the empty space below the rows
 * *means* (the top level takes a drop, the favourites do not), the context menu over it, and how the
 * rows are computed. This owns the scroll viewport, the arithmetic and the paging trigger.
 *
 * The scroll box is **found rather than declared**: it belongs to the `ScrollArea` the section wraps
 * this in, and asking for it by slot would make every caller pass its own scroller down.
 */
const props = defineProps<{
    rows: readonly FlatRow[];
    /** Which of the sidebar's trees these rows are, threaded into every row (see `rowKey`). */
    scope: TreeScope;
}>();

const host = useTemplateRef<HTMLElement>("host");
const viewport = ref<HTMLElement | undefined>(undefined);
const scrollTop = ref(0);
const viewportHeight = ref(0);

/**
 * How many rows above and below the visible run are kept mounted.
 *
 * Not a smoothness tweak: a row that does not exist cannot be focused, and the keyboard moves the
 * selection one row past the edge routinely. Six is enough that the next row is already there when
 * the focus arrives, and small enough that it costs nothing.
 */
const OVERSCAN = 6;

const range = computed(() => {
    const first = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN);
    const visible = Math.ceil((viewportHeight.value || 800) / ROW_HEIGHT) + OVERSCAN * 2;
    return { first, last: Math.min(props.rows.length, first + visible) };
});

const windowed = computed(() =>
    props.rows.slice(range.value.first, range.value.last).map((row, offset) => ({
        row,
        top: (range.value.first + offset) * ROW_HEIGHT
    }))
);

/** The full height the rows would occupy, so the scrollbar means what it says. */
const totalHeight = computed(() => props.rows.length * ROW_HEIGHT);

/**
 * What this section is drawing, told to {@link publishRows} so a Shift-click has an order to measure a
 * range against.
 *
 * The **whole** list rather than the window: a range routinely spans rows that have been scrolled out
 * of the DOM, and a virtual list that published only what it had mounted would draw the range as far
 * as the overscan and stop. Container rows only — a "loading…" line is not something anybody can mark.
 *
 * Cleared on unmount, so a collapsed section stops answering for rows it is no longer showing.
 */
watch(
    () => props.rows,
    (rows) => {
        publishRows(
            props.scope,
            rows.filter((row) => row.kind === "row").map((row) => row.container.id)
        );
    },
    { immediate: true }
);
onBeforeUnmount(() => publishRows(props.scope, []));

/**
 * Fetches the next page of a level whose end is in sight.
 *
 * The trigger is the line {@link flattenTree} puts at the end of a partly-loaded level, and the margin
 * is generous on purpose: arriving at the end and *then* asking is a stall the reader sees, where
 * asking twenty rows early is a request that has usually landed by the time they get there.
 */
const REACH_AHEAD = 20;
watch(
    () => [range.value.first, range.value.last, props.rows.length] as const,
    () => {
        const upto = Math.min(props.rows.length, range.value.last + REACH_AHEAD);
        for (let index = range.value.first; index < upto; index += 1) {
            const row = props.rows[index];
            if (row?.kind === "pending") {
                void loadMoreChildren(row.parentId);
            }
        }
    },
    { immediate: true }
);

function readViewport(): void {
    const element = viewport.value;
    if (element) {
        scrollTop.value = element.scrollTop;
        viewportHeight.value = element.clientHeight;
    }
}

let observer: ResizeObserver | undefined;

onMounted(() => {
    viewport.value = host.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
    const element = viewport.value;
    if (!element) {
        return;
    }
    element.addEventListener("scroll", readViewport, { passive: true });
    observer = new ResizeObserver(readViewport);
    observer.observe(element);
    readViewport();
});

onBeforeUnmount(() => {
    viewport.value?.removeEventListener("scroll", readViewport);
    observer?.disconnect();
});

// Collapsing a level shortens the list, and a scroll position past the new end leaves the window
// looking at nothing. The browser corrects `scrollTop` itself; this is what notices that it did.
watch(totalHeight, () => requestAnimationFrame(readViewport));
</script>

<template>
    <!--
        The rows are positioned rather than stacked: this box is as tall as the whole list so the
        scrollbar is honest, and each rendered row sits at its index. Everything below the visible run
        costs an object in an array rather than a component.
    -->
    <div ref="host" class="relative" :style="{ height: `${totalHeight}px` }">
        <div
            v-for="entry in windowed"
            :key="entry.row.key"
            class="absolute inset-x-0"
            :style="{ top: `${entry.top}px` }"
        >
            <!-- A row this component does not know how to draw is the section's own — the person a
                 group of shared containers belongs to, and nothing else so far. -->
            <slot v-if="entry.row.kind === 'group'" name="group" :row="entry.row" />
            <ContainerRow
                v-else-if="entry.row.kind === 'row'"
                :container="entry.row.container"
                :depth="entry.row.depth"
                :position="entry.row.position"
                :siblings="entry.row.siblings"
                :scope="scope"
            />
            <ContainerRow
                v-else-if="containersById.get(entry.row.parentId)"
                :container="containersById.get(entry.row.parentId)!"
                :depth="entry.row.depth"
                :placeholder="entry.row.kind"
                :scope="scope"
            />
        </div>
    </div>
</template>
