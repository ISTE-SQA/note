<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import {
    containersById,
    expanded,
    isExpandable,
    loadMoreChildren,
    rowKey,
    toggleExpanded,
    type TreeScope
} from "@/state/containers";
import ContainerRow from "./ContainerRow.vue";
import { ROW_HEIGHT, type FlatRow } from "./flatten";
import { anchorAt, markRange, publishRows } from "./selection";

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
        index: range.value.first + offset,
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

/* --- the keyboard ------------------------------------------------------------------------------- */

/**
 * **This is where a tree's keyboard lives, because this is the only thing that knows where a row is.**
 *
 * The rows say `role="tree"`, `aria-level`, `aria-posinset` and `aria-setsize` — the whole vocabulary
 * of a tree widget — and answered none of the keys that vocabulary promises. Tab did not even reach a
 * row: a row was `tabindex="-1"` and the chevron beside it is a real `<button>`, so tabbing through
 * the sidebar landed on one chevron after another and drew a focus ring **around the icon**.
 *
 * Two things follow, and the second is why this cannot live in `ContainerRow`:
 *
 * - **The rows are a roving tab stop.** One row in this section carries `tabindex="0"` — the one last
 *   focused, the first otherwise — and the chevron leaves the tab order entirely. So Tab enters the
 *   section once, at the row you were last on, and Tab again leaves it.
 * - **A row that is not on screen does not exist.** The list is virtualised, so "focus the next row"
 *   is not a DOM operation: the next row has to be brought into the window first, which means
 *   scrolling by index, letting the window re-render, and only then looking the element up. A row
 *   cannot do that for its neighbour, because its neighbour is what may be missing.
 */

/** Which row Tab would enter this section at — the preference. {@link tabStopIndex} is the answer. */
const tabStop = ref(0);

/** The rows a person can land on: a placeholder line and a group heading are not among them. */
function isFocusable(index: number): boolean {
    return props.rows[index]?.kind === "row";
}

function step(from: number, direction: 1 | -1): number {
    for (let index = from + direction; index >= 0 && index < props.rows.length; index += direction) {
        if (isFocusable(index)) {
            return index;
        }
    }
    return from;
}

function edge(direction: 1 | -1): number {
    const from = direction === 1 ? -1 : props.rows.length;
    return step(from, direction);
}

/**
 * Brings a row into the rendered window and puts the focus on it.
 *
 * The scroll is arithmetic rather than `scrollIntoView`, because the element to scroll to is exactly
 * what does not exist yet. `readViewport` is called by hand afterwards so the window recomputes in
 * this tick rather than on the browser's scroll event, which arrives too late to render before the
 * focus is asked for.
 */
async function focusRow(index: number): Promise<void> {
    if (!isFocusable(index)) {
        return;
    }
    tabStop.value = index;
    const element = viewport.value;
    if (element) {
        // A row's worth of margin either side, so an arrow key never parks a row flush against the
        // edge — which reads as "and that is the last one" when there are forty more below it.
        const top = index * ROW_HEIGHT - ROW_HEIGHT;
        const bottom = (index + 1) * ROW_HEIGHT + ROW_HEIGHT;
        if (top < element.scrollTop) {
            element.scrollTop = Math.max(0, top);
        } else if (bottom > element.scrollTop + element.clientHeight) {
            element.scrollTop = bottom - element.clientHeight;
        }
        readViewport();
    }
    await nextTick();
    host.value?.querySelector<HTMLElement>(`[data-row-index="${index}"] [data-slot=container-row]`)?.focus();
}

/** The container a row is *about*, which for a link is what it points at. */
function subjectOf(row: FlatRow): { id: string; expandable: boolean } | undefined {
    if (row.kind !== "row") {
        return undefined;
    }
    const linkTo = row.container.linkTo;
    const subject = (linkTo ? containersById.get(linkTo) : undefined) ?? row.container;
    return { id: subject.id, expandable: isExpandable(subject) };
}

function isOpen(row: FlatRow): boolean {
    return row.kind === "row" && expanded.has(rowKey(props.scope, row.container.id));
}

function toggle(row: FlatRow): void {
    if (row.kind !== "row") {
        return;
    }
    toggleExpanded(rowKey(props.scope, row.container.id), row.container.linkTo ?? row.container.id);
}

/**
 * The tree's keys, on the list rather than on each row: every one of them is about a row *other* than
 * the one the key was pressed on.
 *
 * `Home`/`End` and the arrows are the ARIA tree pattern. `Shift` with an arrow extends the marked run
 * the way it does with a click, and an arrow on its own makes the row it lands on a selection of one —
 * which is what makes the pair work at all, since a range is measured from an anchor somebody set.
 *
 * **Moving is not opening.** An arrow key walks the tree and leaves the panes alone; `Enter` is what
 * opens what a row names, and it does it by clicking the row so that there is one answer to "what does
 * opening this do" rather than two.
 */
function onKeydown(event: KeyboardEvent): void {
    const cell = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-row-index]");
    const from = Number(cell?.dataset.rowIndex ?? "-1");
    if (from < 0 || !isFocusable(from)) {
        return;
    }
    const row = props.rows[from]!;
    const subject = subjectOf(row);

    const go = (to: number): void => {
        if (to === from) {
            return;
        }
        const landing = props.rows[to];
        if (landing?.kind !== "row") {
            return;
        }
        if (event.shiftKey) {
            markRange(props.scope, landing.container.id);
        } else {
            anchorAt(props.scope, landing.container.id);
        }
        void focusRow(to);
    };

    switch (event.key) {
        case "ArrowDown":
            go(step(from, 1));
            break;
        case "ArrowUp":
            go(step(from, -1));
            break;
        case "Home":
            go(edge(1));
            break;
        case "End":
            go(edge(-1));
            break;
        case "ArrowRight":
            // Shut and expandable: open it. Already open: step into it, which is the row below.
            if (subject?.expandable && !isOpen(row)) {
                toggle(row);
            } else if (isOpen(row)) {
                go(step(from, 1));
            }
            break;
        case "ArrowLeft":
            // Open: shut it. Shut: step out to the level above, which is the nearest row less deep.
            if (isOpen(row)) {
                toggle(row);
            } else {
                for (let index = from - 1; index >= 0; index -= 1) {
                    const above = props.rows[index];
                    if (above?.kind === "row" && above.depth < row.depth) {
                        go(index);
                        break;
                    }
                }
            }
            break;
        case "Enter":
            cell?.querySelector<HTMLElement>("[data-slot=container-row]")?.click();
            break;
        default:
            return;
    }
    // Only for a key this actually answered: the default above returns before here, so Escape still
    // reaches the tree and a plugin's own chord is never eaten on the way past.
    event.preventDefault();
    event.stopPropagation();
}

/** A click on a row moves the tab stop too, so Tab comes back to where the mouse last was. */
function onFocusIn(event: FocusEvent): void {
    const index = Number(
        (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-row-index]")?.dataset.rowIndex ?? "-1"
    );
    if (index >= 0 && isFocusable(index)) {
        tabStop.value = index;
    }
}

/**
 * **The row that actually carries `tabindex="0"`, which has to be one that exists.**
 *
 * A roving tab stop assumes the items are all there, and in a virtualised list they are not: scroll
 * the tree and the row the stop points at is unmounted, so the section carries **no** tab stop and
 * Tab cannot get into it at all. With the chevrons taken out of the tab order there is then nothing
 * left in the whole tree to tab to, which is "Tab no longer works" — measured on a scrolled sidebar:
 * one row with `tabindex="0"` in the entire sidebar, and it belonged to a different section.
 *
 * So the preference is remembered and the *answer* is clamped to the window: the row last focused
 * while it is rendered, and otherwise the first row in view. Which is also the better behaviour on
 * its own terms — Tab enters the tree at the top of what you are looking at, rather than at a row
 * eight hundred lines above it.
 *
 * The list shortening under it — a level collapsed, a container deleted — falls out of the same
 * clamp, so there is no separate watcher for it.
 */
const tabStopIndex = computed(() => {
    const wanted = tabStop.value;
    if (wanted >= range.value.first && wanted < range.value.last && isFocusable(wanted)) {
        return wanted;
    }
    for (let index = range.value.first; index < range.value.last; index += 1) {
        if (isFocusable(index)) {
            return index;
        }
    }
    return -1;
});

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
    <div ref="host" class="relative" :style="{ height: `${totalHeight}px` }" @keydown="onKeydown" @focusin="onFocusIn">
        <!--
            `data-row-index` is how a key press finds out which row it happened on. The row itself
            cannot say: the same container is two rows when a link names it, so its id is not an
            answer, and the index is what every one of these keys is arithmetic about anyway.
        -->
        <div
            v-for="entry in windowed"
            :key="entry.row.key"
            class="absolute inset-x-0"
            :data-row-index="entry.index"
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
                :tab-stop="entry.index === tabStopIndex"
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
