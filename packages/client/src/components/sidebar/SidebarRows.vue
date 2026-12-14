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
import { rowHeight, type FlatRow } from "./flatten";
import { anchorAt, markRange, publishRows } from "./selection";
import { MAX_PINNED, offsetToClear, pinnedRows, stickyCap, stickyShape, type PinnedRow } from "./sticky";

/**
 * A window over a flat list of tree rows — the virtualisation, and nothing else.
 *
 * It was `ContainerTree`'s until the sidebar grew a second and a third tree. All three have the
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
 * Where the rows begin inside the scroll box's content: the section's own padding above them, and the
 * skeleton lines while the top level is loading. Row `i` is at `hostTop + i × stride` in the box's
 * coordinates, which is the one conversion the pinned rows need to be exact rather than close.
 *
 * Measured when the box or the rows change, never on scroll — a scroll moves both by the same amount.
 */
const hostTop = ref(0);
/**
 * How far below the top of the scroll box the first row stands when the list is scrolled all the way
 * up — the section's own top padding — and so where the pinned rows stand too. Drawn at the very top
 * edge instead, a folder's copy sat that much higher than the folder itself did a moment before it
 * scrolled away, and the level visibly hopped up as it pinned (reported 2026-10-10).
 */
const inset = ref(0);

/**
 * How many rows above and below the visible run are kept mounted.
 *
 * Not a smoothness tweak: a row that does not exist cannot be focused, and the keyboard moves the
 * selection one row past the edge routinely. Six is enough that the next row is already there when
 * the focus arrives, and small enough that it costs nothing.
 */
const OVERSCAN = 6;

const range = computed(() => {
    const first = Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - OVERSCAN);
    const visible = Math.ceil((viewportHeight.value || 800) / rowHeight.value) + OVERSCAN * 2;
    return { first, last: Math.min(props.rows.length, first + visible) };
});

/**
 * The rows drawn: the visible run, and the levels it is inside.
 *
 * An open row holds itself at the top while its children scroll past (see {@link holds}), and it can
 * only do that while it exists — so the rows above the run that the run is inside stay mounted however
 * far up they are. That is the length of one path up the tree, never more.
 */
const windowed = computed(() => {
    const { first, last } = range.value;
    const indices: number[] = [];
    const parent = shape.value.parent;
    for (let at = first < parent.length ? parent[first]! : -1; at !== -1; at = parent[at]!) {
        indices.unshift(at);
    }
    for (let index = first; index < last; index += 1) {
        indices.push(index);
    }
    return indices.flatMap((index) => {
        const row = props.rows[index];
        return row ? [{ row, index, top: index * rowHeight.value, extent: holds(index) }] : [];
    });
});

/** The full height the rows would occupy, so the scrollbar means what it says. */
const totalHeight = computed(() => props.rows.length * rowHeight.value);

/* --- the pinned rows ----------------------------------------------------------------------------- */

/**
 * **The open levels the reader is inside, drawn at the top of the scroll box** (`sticky.ts`).
 *
 * The shape is one pass over the rows when they change; the stack is a few steps up its parent
 * pointers per scroll. Neither measures anything, which is what lets this run on every scroll event of
 * a list that is itself only cheap because it never measures.
 */
const shape = computed(() => stickyShape(props.rows));
const cap = computed(() => stickyCap(viewportHeight.value, rowHeight.value));
/** How far the rows have been scrolled past the line the stack is drawn from ({@link inset}). */
const offset = computed(() => scrollTop.value - hostTop.value + inset.value);

/**
 * **The browser pins the rows, not this script** (2026-10-10).
 *
 * The stack was first a layer of copies placed from the scroll event. A scroll event arrives after the
 * compositor has already drawn the frame it describes, so for a frame the level's own row had scrolled
 * away with nothing in its place, and then its copy appeared — the list looked as if it overshot and
 * snapped back, every time a level pinned, and the copy being pushed out lagged its sibling the same
 * way. Position on the compositor is what CSS `sticky` is: an open row is drawn inside a box as tall as
 * its whole level and sticks to the top inside it, `inset` + one stride per level above it, so it
 * stands exactly where `pinnedRows` says and the box's end is what pushes it out. It is the real row,
 * so its focus, rename box, menu and drag are simply its own.
 *
 * Returns the height of that box, or 0 for a row that does not hold: one with nothing open under it,
 * or deeper than the stack may go (`stickyCap`, which keeps the outermost).
 */
function holds(index: number): number {
    const row = props.rows[index];
    const last = shape.value.last[index] ?? index;
    if (!row || last <= index || row.depth >= cap.value) {
        return 0;
    }
    return (last - index + 1) * rowHeight.value;
}

/**
 * The stack as `sticky.ts` works it out — which the browser is drawing, but which the script still
 * needs to know: which row casts the shadow, which rows take a drop only into themselves, what a click
 * brings back into place, and how far the keyboard has to scroll to clear it. A frame late, which
 * none of those can see. Hands back the previous array when nothing moved, so scrolling inside one
 * level re-renders nothing.
 */
const pinned = computed<(PinnedRow & { row: FlatRow })[]>((previous) => {
    const next = pinnedRows(shape.value, offset.value, rowHeight.value, cap.value).flatMap((entry) => {
        const row = props.rows[entry.index];
        return row ? [{ ...entry, row }] : [];
    });
    const same =
        previous !== undefined &&
        previous.length === next.length &&
        next.every((entry, slot) => entry.row === previous[slot]!.row && entry.top === previous[slot]!.top);
    return same ? previous : next;
});

/**
 * How much room a row needs above it to be seen when something scrolls it into view: as many pinned
 * rows as it has levels above it, up to the stack's limit, and the 8px every row asks for anyway. A
 * row brought in at the top edge otherwise lands under its own ancestors. Handed down as a variable
 * the row's `scroll-margin-top` reads, so `scrollIntoView` and the browser's own focus scrolling both
 * honour it.
 */
function clearance(row: FlatRow): string {
    const levels = Math.min(cap.value, row.depth);
    return `${levels * rowHeight.value + (levels > 0 ? inset.value : 0) + 8}px`;
}

/** The slot each pinned row holds in the stack, by row index. */
const pinnedSlots = computed(() => new Map(pinned.value.map((entry, slot) => [entry.index, slot])));

/**
 * Takes the reader to a pinned row's own line, at the height it is held at — so the row under the
 * pointer stays under the pointer and the rest of the list moves instead. VS Code does the same.
 *
 * This is what makes closing a level from the stack land somewhere sensible. The level shuts, the rows
 * that were its children are gone, and without this the reader would be left wherever the shorter list
 * happens to put them — usually at whatever came a thousand rows after the level, with no idea how
 * they got there. With it, the row they just closed is where their eye already is.
 *
 * Every plain click on a pinned row does it, not only the ones that close: opening a document from
 * its pinned row is a gesture about that row, and the list showing that row's beginning is what the
 * reader has just asked to look at. Shift and Ctrl clicks are left alone — they build a selection,
 * and a selection is built where you are.
 */
async function revealPinned(index: number, slot: number): Promise<void> {
    const element = viewport.value;
    if (!element) {
        return;
    }
    element.scrollTop = hostTop.value - inset.value + (index - slot) * rowHeight.value;
    readViewport();
    await nextTick();
    host.value
        ?.querySelector<HTMLElement>(`[data-row-index="${index}"] [data-slot=container-row]`)
        ?.focus({ preventScroll: true });
}

/**
 * Captured, because the chevron stops its click from bubbling (it must not also open the row) and a
 * click on the chevron is the commonest way to close a level from the stack.
 *
 * The scroll waits for the next frame: the click is still being handled when this runs, and the level
 * has not shut yet. The frame comes before anything is painted, so the list is never drawn closed at
 * the old position.
 */
function onPinnedClick(event: MouseEvent): void {
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
        return;
    }
    const line = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-row-index]");
    const index = line ? Number(line.dataset.rowIndex) : -1;
    const slot = pinnedSlots.value.get(index);
    if (slot === undefined) {
        return;
    }
    requestAnimationFrame(() => void revealPinned(index, slot));
}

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
 * is generous on purpose: arriving at the end and *then* asking is a stall the reader sees, where asking
 * twenty rows early is a request that has usually landed by the time they get there.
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
    const element = viewport.value;
    if (element) {
        // A row's worth of margin either side, so an arrow key never parks a row flush against the
        // edge — which reads as "and that is the last one" when there are forty more below it.
        //
        // The top edge is the bottom of the pinned rows rather than of the box: walking up the tree
        // brings rows in under the very levels that pin themselves there, and a focused row hidden
        // behind its own parent's copy is a focus nobody can see.
        const stride = rowHeight.value;
        const bottom = hostTop.value + (index + 1) * stride + stride;
        const scrolled = element.scrollTop - hostTop.value + inset.value;
        const clear = offsetToClear(shape.value, index, scrolled, stride, cap.value, stride);
        if (clear < scrolled) {
            element.scrollTop = hostTop.value - inset.value + clear;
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
 * Moves the focus from row `from` to row `to` and marks it: the marked run grows to it when `extend`,
 * otherwise it becomes a selection of one. False, doing nothing, when `to` is `from` or not a row.
 */
function moveTo(from: number, to: number, extend: boolean): boolean {
    if (to === from) {
        return false;
    }
    const landing = props.rows[to];
    if (landing?.kind !== "row") {
        return false;
    }
    if (extend) {
        markRange(props.scope, landing.container.id);
    } else {
        anchorAt(props.scope, landing.container.id);
    }
    void focusRow(to);
    return true;
}

/** `ArrowRight` on `row`, at `from`: opens a shut level, or steps into an open one with `go`. */
function stepIn(
    row: FlatRow,
    from: number,
    subject: { expandable: boolean } | undefined,
    go: (to: number) => boolean
): void {
    // Shut and expandable: open it. Already open: step into it, which is the row below.
    if (subject?.expandable && !isOpen(row)) {
        toggle(row);
    } else if (isOpen(row)) {
        /*
         * **Into it, or nowhere.** The row below an open level is only its first child once
         * the children have arrived; until then it is the "loading…" line, which nothing can
         * land on — so stepping to "the next row" jumped over the level entirely and landed
         * on its next *sibling*, one press after the Right that opened it. Depth is what tells
         * a child from a sibling, and a level still loading simply does not move the focus.
         */
        const below = props.rows[step(from, 1)];
        if (below?.kind === "row" && below.depth > row.depth) {
            go(step(from, 1));
        }
    }
}

/** `ArrowLeft` on `row`, at `from`: shuts an open level, or steps out of a shut one with `go`. */
function stepOut(row: FlatRow, from: number, go: (to: number) => boolean): void {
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

    /** @param extend whether this is a Shift gesture that grows the marked run rather than replacing it. */
    const go = (to: number, extend = event.shiftKey): boolean => moveTo(from, to, extend);

    switch (event.key) {
        case "Tab": {
            /*
             * Tab walks like an arrow, and **Shift means backwards here rather than "extend"** — that
             * is what Shift+Tab has meant everywhere since before any of this, and a range that grew
             * while somebody was tabbing back up the tree would be nobody's idea of either key.
             *
             * At the first row going back, or the last going forward, the key is deliberately *not*
             * answered: no `preventDefault`, so the browser does what Tab always does and the focus
             * leaves the sidebar. That is the only way out of a list that is otherwise a tab trap.
             */
            if (!go(step(from, event.shiftKey ? -1 : 1), false)) {
                return;
            }
            break;
        }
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
            stepIn(row, from, subject, go);
            break;
        case "ArrowLeft":
            stepOut(row, from, go);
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

/**
 * **Every drawn row is a tab stop**, so Tab walks the tree the way it walked the chevrons before it.
 *
 * The other arrangement — one stop per section, Tab in and Tab out, arrows inside — is the ARIA tree
 * pattern and was the first thing built here. It is not what this sidebar is for: the rows are the
 * product's main index and people move through them with Tab. Two things went wrong with the roving
 * version and both are worth remembering, because they are what a virtualised list does to any
 * scheme like it. The stop is a row, and a row that has scrolled away does not exist — so the section
 * quietly had no way in at all. And with the chevrons taken out of the tab order to stop Tab ringing
 * the icon, "no way in" meant the whole tree.
 *
 * A stop on every row has neither problem, and needs {@link onKeydown} to answer Tab for the same
 * reason it answers the arrows: past the edge of the rendered window there is no next row to tab to,
 * and native Tab would jump straight out of the sidebar six rows early.
 */

function readViewport(): void {
    const element = viewport.value;
    if (element) {
        scrollTop.value = element.scrollTop;
        viewportHeight.value = element.clientHeight;
    }
}

/**
 * Where the rows start in the scroll box's content — see {@link hostTop}. A layout read, so it is done
 * when the box is resized or the rows change and never from the scroll handler.
 */
function measureHost(): void {
    const element = viewport.value;
    const rows = host.value;
    if (element && rows) {
        hostTop.value = rows.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
        const above = rows.parentElement ? Number.parseFloat(getComputedStyle(rows.parentElement).paddingTop) : 0;
        inset.value = Math.min(hostTop.value, Number.isFinite(above) ? above : 0);
    }
}

let observer: ResizeObserver | undefined;

onMounted(() => {
    viewport.value = host.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
    const element = viewport.value;
    if (!element) {
        return;
    }
    /*
     * **The scroll box stops being a tab stop.**
     *
     * reka's `ScrollAreaViewport` carries `tabindex="0"` so that a keyboard can scroll a region whose
     * contents it cannot otherwise reach. Here it can: every row is focusable and the arrows walk
     * them, scrolling as they go. What the stop actually did was take a Tab press and show nothing —
     * the viewport's focus ring is drawn behind the rows — so tabbing towards the sidebar appeared to
     * do nothing at all, once immediately before the tree and once before the shared list.
     *
     * Set here rather than in `components/ui/scroll-area`, which is the shadcn CLI's file and is never
     * hand-edited (CLAUDE.md §3). It is this sidebar's decision and not every scroll area's.
     */
    element.tabIndex = -1;
    element.addEventListener("scroll", readViewport, { passive: true });
    observer = new ResizeObserver(() => {
        measureHost();
        readViewport();
    });
    observer.observe(element);
    measureHost();
    readViewport();
});

onBeforeUnmount(() => {
    viewport.value?.removeEventListener("scroll", readViewport);
    observer?.disconnect();
});

// Collapsing a level shortens the list, and a scroll position past the new end leaves the window
// looking at nothing. The browser corrects `scrollTop` itself; this is what notices that it did.
watch(totalHeight, () =>
    requestAnimationFrame(() => {
        measureHost();
        readViewport();
    })
);
</script>

<template>
    <!--
        The rows are positioned rather than stacked: this box is as tall as the whole list so the
        scrollbar is honest, and each rendered row sits at its index. Everything below the visible run
        costs an object in an array rather than a component.
    -->
    <!--
        `isolate`: the pinned rows' z-indices order them among themselves and must not reach the page,
        where they stood above a plugin's dialog backdrop (drawn inside the plugin's mount, ADR 0004)
        as white strips.
    -->
    <div ref="host" class="relative isolate" :style="{ height: `${totalHeight}px` }" @keydown="onKeydown">
        <!--
            The strip above the pinned rows (`sticky.ts`). They stand `inset` below the edge, where the
            first row stands with the list at its top, so a level pins exactly where its own row was —
            and the rows scrolling up beneath them would show through the strip above as a sliver. So
            it is covered, by a layer the browser keeps at the top as it keeps the rows: at rest it lies
            over the section's own padding, which is the same strip. A row being pushed out of the stack
            slides under it, as a row leaving the box would. `data-slot` is how a section tells it from
            its own empty space when a drag passes over it.
        -->
        <div
            v-if="inset > 0 && rows.length > 0"
            class="sticky z-10 h-0"
            :style="{ top: `${inset}px` }"
            aria-hidden="true"
            data-slot="sidebar-pinned"
        >
            <div class="absolute inset-x-0 bg-background" :style="{ top: `${-inset}px`, height: `${inset}px` }" />
        </div>

        <!--
            `data-row-index` is how a key press finds out which row it happened on. The row itself
            cannot say: the same container is two rows when a link names it, so its id is not an
            answer, and the index is what every one of these keys is arithmetic about anyway.

            **An open row is drawn in a box as tall as its level** (`holds`), and sticks to the top
            inside it, one stride per level below the stack's edge. The box lets everything through to
            the rows it lies over; only the row itself takes the pointer. Opaque, a full stride with
            the gap, so nothing passing beneath shows between two pinned rows, and the outer levels lie
            over the inner ones, so a row being pushed out slides under its parent. The captured click
            is what brings a pinned row back to its own line (`onPinnedClick`) — captured, because the
            chevron stops its click from bubbling.
        -->
        <div
            v-for="entry in windowed"
            :key="entry.row.key"
            class="absolute inset-x-0"
            :class="entry.extent > 0 && 'pointer-events-none'"
            :data-row-index="entry.index"
            :style="{
                top: `${entry.top}px`,
                height: entry.extent > 0 ? `${entry.extent}px` : undefined,
                '--pinned-clearance': clearance(entry.row)
            }"
            @click.capture="onPinnedClick"
        >
            <div
                :class="[
                    entry.extent > 0 && 'pointer-events-auto sticky bg-background',
                    entry.extent > 0 &&
                        pinned.at(-1)?.index === entry.index &&
                        'shadow-[0_3px_3px_-3px_rgb(0_0_0/0.3)] dark:shadow-[0_3px_3px_-3px_rgb(0_0_0/0.8)]'
                ]"
                :style="
                    entry.extent > 0
                        ? {
                              top: `${inset + entry.row.depth * rowHeight}px`,
                              height: `${rowHeight}px`,
                              zIndex: MAX_PINNED - entry.row.depth + 1
                          }
                        : undefined
                "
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
                    :pinned="pinnedSlots.has(entry.index)"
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
    </div>
</template>
