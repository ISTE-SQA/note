<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Checkbox } from "@note/ui/checkbox";
import { Label } from "@note/ui/label";
import { anchorAt } from "@note/ui/lib/anchor";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import TableCell, { type Step } from "../components/TableCell.vue";
import {
    addColumn,
    addRow,
    clearColumnWidths,
    initialise,
    MIN_COLUMN_SHARE,
    moveColumn,
    moveRow,
    removeColumn,
    removeRow,
    setAlign,
    setColumnWidths,
    setHeaderRow,
    settleBirths,
    type CellAlign,
    type Grid
} from "../lib/model";
import { registerGrid } from "../lib/grids";
import { bindGrid } from "../lib/useGrid";
import { embedExitEvent, type ContainerContext, type DocumentHandle } from "@note/plugin-api";
import {
    blockSource,
    containerCommands,
    containerDrop,
    containerFromDrag,
    announceBlockTaken,
    draggedContainer,
    dropEffectFor,
    dropModeOf,
    endBlockDrop,
    endTextDrag,
    isContainerDrag,
    isTextDrag,
    offerBlockDrop,
    offerTextDrag,
    placeEmbedInEditor,
    SETUP_ORIGIN,
    takeBlockDrop,
    takeTextDrag,
    tableCommand
} from "@note/editor-document";
import { EditorView } from "@codemirror/view";
import type { RenderMode } from "@note/protocol";
import {
    computed,
    nextTick,
    onBeforeUnmount,
    ref,
    shallowRef,
    watch,
    watchEffect,
    type Directive,
    type Ref
} from "vue";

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

/**
 * Which row and column the pointer is inside at all, which is what makes that axis' grip appear.
 *
 * A row is an element, so `hoverRow` is one listener on the `<tr>` and the whole row counts. **A
 * column is not**, and that asymmetry was visible: `hoverColumn` was set by the header strip alone,
 * so the column's ⋯ only existed while the pointer was in the 1.25rem band above the grid — reaching
 * for it from inside the column meant crossing a gap where nothing was drawn yet, and from inside a
 * cell the control simply was not there. The cells set it too, which is the same statement made once
 * per element because HTML has no element for a column.
 */
const hoverRow = ref<string | null>(null);
const hoverColumn = ref<string | null>(null);
/**
 * Which axis the pointer is on the *grip* of. Separate from {@link hoverRow} because the two answer
 * different questions: a grip shows itself when its row or column is under the pointer at all, but the
 * band of colour that says "this is what the menu will act on" belongs to the grip alone — a table
 * where every row lit up as the pointer crossed it would be a table that flashes while you read it.
 */
const gripRow = ref<string | null>(null);
const gripColumn = ref<string | null>(null);

/**
 * The open menu: which row or column it is for.
 *
 * Drawn by `@note/ui`'s `Popover` against the grip that opened it, which is read on every reposition
 * so the menu follows the page when it scrolls. It used to be a `fixed` box at the grip's left edge
 * with no collision pass, and a row's grip is at the table's right edge: on a table as wide as the
 * page the menu hung off the side of the window and under the document's scrollbar, which took the
 * click meant for "Delete row" (2026-11-19).
 */
const menu = ref<{ kind: "row" | "column"; id: string; index: number } | null>(null);
/** The grip the open menu belongs to. Not reactive: only the anchor reads it, and only on demand. */
let menuGrip: HTMLElement | undefined;
const menuAnchor = anchorAt(() => {
    const rect = menuGrip?.getBoundingClientRect();
    return rect ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : { x: 0, y: 0 };
});

/**
 * The row and column drawn as the subject of the controls: the one whose grip is hovered, and the one
 * whose menu is open — the menu is a step away from the grip, and the highlight has to survive the
 * pointer travelling to it, or the answer to "which row am I deleting" disappears on the way there.
 */
const hotRow = computed(() => (menu.value?.kind === "row" ? menu.value.id : gripRow.value));
const hotColumn = computed(() => (menu.value?.kind === "column" ? menu.value.id : gripColumn.value));

const editable = computed(() => props.ctx.permission.value === "edit" || props.ctx.permission.value === "admin");

/**
 * What a cell's editor is given (ADR 0072) — built **once** for the grid rather than per cell.
 *
 * A table is a hundred editors on a bad day, and three arrays rebuilt for each of them is three
 * hundred closures whose only difference is nothing. They are also identical by construction: every
 * cell's gestures are aimed at the *table*, so a container made with `/embed` inside a cell is a
 * child of the table and outlives nothing.
 *
 * `sections: false` on the grips for the same reason the mail composer sets it: they move a paragraph
 * around inside a cell, and a heading typed into a cell is not something to drag into the sidebar.
 */
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, options);
const here = { containerId: props.ctx.containerId };
const cellCommands = [tableCommand(props.ctx, here), ...containerCommands(props.ctx, here)];
const cellExtensions = [
    containerDrop(props.ctx, { ...here, prefer: "link" }),
    blockSource(props.ctx, { ...here, sections: false })
];

/** A size asked for at creation, clamped to something a person would want to look at. */
function requestedSize(config: Record<string, unknown> | null): { rows: number; columns: number } | undefined {
    const rows = Number(config?.rows);
    const columns = Number(config?.columns);
    if (!Number.isFinite(rows) && !Number.isFinite(columns)) {
        return undefined;
    }
    return {
        rows: Math.min(50, Math.max(1, Math.floor(rows) || 3)),
        columns: Math.min(20, Math.max(1, Math.floor(columns) || 3))
    };
}
const columns = computed(() => grid.value?.columns ?? []);
const rows = computed(() => grid.value?.rows ?? []);
const headerRow = computed(() => grid.value?.headerRow ?? true);

void props.ctx.document(props.ctx.containerId).then(async (value) => {
    await value.ready;
    // A container that has just been created has an empty document. Filling it here rather than at
    // creation keeps the two paths — "the shell made one" and "the importer made one" — identical.
    //
    // The size comes from `container.config` when somebody asked for one: the type's `agentSchema`
    // offers `rows` and `columns`, and a schema that takes a number nothing reads is exactly the kind
    // of promise this milestone was about removing. The default is still 3 × 3.
    // `SETUP_ORIGIN`: giving an empty table its rows is what opening one costs, not something a
    // person did, and the page's undo stack must not begin with it (ADR 0084).
    initialise(value.doc, requestedSize(props.ctx.container.value.config), SETUP_ORIGIN);
    handle.value = value;
    const bound = bindGrid(value);
    release = bound.dispose;
    watchEffect(() => {
        grid.value = bound.grid.value;
    });
    // The scaffold above can race a table that was made filled — see `settleBirths`. Whoever may edit
    // repairs the merge when it arrives, as setup rather than as a step anybody would undo.
    watch(
        bound.grid,
        () => {
            if (editable.value) {
                settleBirths(value.doc, SETUP_ORIGIN);
            }
        },
        { immediate: true }
    );
});

onBeforeUnmount(() => release?.());

/**
 * Showing a cell somebody found with `Ctrl+F` (ADR 0059).
 *
 * The caret goes **into** the cell with the matched words selected, rather than the cell being
 * outlined: it leaves the person in the place they were sent to rather than beside it, and a
 * selection is something the editor already knows how to draw — including when the table is
 * read-only, where CodeMirror still holds a selection it simply will not let you type over.
 *
 * The offsets are into the cell's text, which is the document the editor is over (ADR 0072), so they
 * are positions in `view.state.doc` directly. They are clamped: a colleague may have shortened the
 * cell between the search and the click, and a selection past the end throws.
 */
onBeforeUnmount(
    registerGrid(props.ctx, {
        select(range) {
            const view = viewAt(range.row, range.column);
            if (!view) {
                // The row was deleted between the search and the click, or this is a rendering with
                // no grid in it. The shell opens the table in a tab instead.
                return false;
            }
            const length = view.state.doc.length;
            view.focus();
            view.dispatch({
                selection: { anchor: Math.min(range.from, length), head: Math.min(range.to, length) },
                scrollIntoView: true
            });
            // The cell into the middle of the pane, which the editor's own scroll does not do: it
            // keeps the caret visible inside its own scroller, and a one-line cell has none.
            view.dom.scrollIntoView({ block: "center", inline: "nearest" });
            return true;
        }
    })
);

function doc() {
    return handle.value!.doc;
}

/**
 * The editor behind a cell, by grid position.
 *
 * A cell is an editor since ADR 0072, and `findFromDOM` is how CodeMirror hands back the view behind
 * an element — the alternative being a ref per cell in a grid that is rebuilt whenever a row moves.
 * Answers `null` for a row deleted between a gesture and its effect, and for a rendering with no grid
 * in it.
 */
function viewAt(rowIndex: number, columnIndex: number): EditorView | null {
    const host = root.value?.querySelector<HTMLElement>(`[data-cell="${rowIndex}-${columnIndex}"] .cm-editor`);
    return host ? EditorView.findFromDOM(host) : null;
}

/**
 * **A cell is a box, and all of it belongs to the cell** — the three handlers below are that one
 * sentence, said to the pointer.
 *
 * A row is as tall as its tallest cell, and since ADR 0072 a cell can hold an embedded page. So a
 * cell with one word in it, in a row with a directory in it, is thirty pixels of editor at the top of
 * two hundred and fifty pixels of `<td>`. Everything below that line was **dead**: measured on
 * 2026-08-26, a container dropped into the middle of such a cell embedded nothing and opened itself
 * in a tab instead — the editor never saw the drag, so nothing called `preventDefault`, and the
 * shell's pane took back the drop it had stood aside for (`EditorPane.onDragOverBubble`). A click
 * there focused nothing at all.
 *
 * Neither is a table bug in the sense of a wrong rule; both are the same thing missing. The editor
 * listens on the editor, which is the right target everywhere else in the product, because everywhere
 * else the editor is what you can see.
 *
 * `defaultPrevented` is how these stand back: over the text the editor's own handlers
 * (`containerDrop`) run first and take it, and one drop stays one embed.
 */
/**
 * Whether the pointer has missed the editor — which is the whole of what "the dead space" means.
 *
 * A container drop does not need this, because the editor's own `dragover` prevents the default over
 * the text and `defaultPrevented` says so. **Text used not to work that way**: `contentDOM` is
 * `contenteditable` and the browser accepts a text drop on one natively, with no listener and
 * therefore nothing prevented for a `<td>` handler to stand back from. It does now — `textDrag()` is
 * in every editor's setup — so this is belt and braces for Note's own text, and still the whole
 * answer for a drag out of another application, which the editor leaves to the browser as before.
 *
 * `.cm-editor` also covers everything mounted inside an embed in this cell, which retargets to an
 * element inside it on the way out of that container's shadow root. The resizer is the same exclusion
 * `onCellPointerDown` makes, for the same reason.
 */
function missedTheEditor(event: DragEvent): boolean {
    const target = event.target as HTMLElement | null;
    return !!target && !target.closest(".cm-editor, .note-resizer");
}

/**
 * What this cell would do with the drag, or nothing if the answer is nothing.
 *
 * Two kinds reach here and they are told apart by what the drag *carries*, not by where it came from:
 * a container (the sidebar, a card's grip, a heading) is embedded at the end of the cell, and text
 * goes where the pointer is — put there by the cell's own editor, which is the only thing that can
 * draw the line saying where that is.
 */
function offeredToCell(rowIndex: number, columnIndex: number, event: DragEvent): "container" | "text" | null {
    if (event.defaultPrevented || !editable.value) {
        return null;
    }
    if (isContainerDrag(event)) {
        return "container";
    }
    return isTextDrag(event) && missedTheEditor(event) && viewAt(rowIndex, columnIndex) ? "text" : null;
}

function onCellDragOver(rowIndex: number, columnIndex: number, event: DragEvent): void {
    const offered = offeredToCell(rowIndex, columnIndex, event);
    const view = viewAt(rowIndex, columnIndex);
    if (!offered || !view) {
        return;
    }
    if (offered === "container") {
        event.preventDefault();
        if (event.dataTransfer) {
            // The same two effects the editor offers, so the pointer says the same thing over the
            // whole cell: a reference, or an embed with shift — a cell is a page (`dropModeOf`).
            event.dataTransfer.dropEffect = dropEffectFor(dropModeOf(event, "link"));
        }
        // And the same *rule*, drawn by the cell's own editor, so the dead space answers where the
        // text does instead of going quiet two pixels below the last line (ADR 0012).
        offerBlockDrop(view, event, "link");
        return;
    }
    // Text is the editor's business — which of move and copy this is, where it would land, and the
    // line that says so. The cell contributes the one thing the editor cannot know about a pointer
    // nowhere near it: that this box is that editor's.
    offerTextDrag(view, event);
}

/**
 * The line the offer above drew, taken away when the pointer moves on.
 *
 * `dragleave` fires on this `<td>` for every hop between the elements inside it as well, so the
 * `relatedTarget` is what tells "gone" from "moved a pixel" — and the editor's own `dragleave`
 * handling does exactly the same test for exactly this reason.
 */
function onCellDragLeave(rowIndex: number, columnIndex: number, event: DragEvent): void {
    const cell = event.currentTarget as HTMLElement;
    const going = event.relatedTarget;
    if (going instanceof Node && cell.contains(going)) {
        return;
    }
    const view = viewAt(rowIndex, columnIndex);
    if (view) {
        endTextDrag(view);
        endBlockDrop(view);
    }
}

async function onCellDrop(rowIndex: number, columnIndex: number, event: DragEvent): Promise<void> {
    const offered = offeredToCell(rowIndex, columnIndex, event);
    const view = viewAt(rowIndex, columnIndex);
    if (!offered || !view) {
        return;
    }
    if (offered === "container") {
        const dropped = containerFromDrag(event, "link");
        if (!dropped) {
            return;
        }
        // The whole payload, read **now**: `dataTransfer` is unreadable the moment this handler
        // returns, and the announcement below happens an await later. Read from the event afterwards
        // it was always empty, so a block dropped in a cell's dead space never left the place it came
        // from — the copy half of a report on 2026-08-28, for the one path the editor does not answer.
        const carried = draggedContainer(event);
        event.preventDefault();
        // Where the rule was, not the end of the cell: a drop aimed between two blocks in a cell used
        // to land under both of them.
        await placeEmbedInEditor(props.ctx, view, dropped.containerId, dropped.mode, takeBlockDrop(view), here);
        // A block that came from this page leaves the place it came from (ADR 0012). The cell answers
        // for the space around its editor, so it has to say this itself — the editor never saw the
        // drop, which is the whole reason these three handlers exist. After the insert, never before:
        // the source obeys synchronously, and a page that re-renders takes this cell's editor with it.
        if (carried) {
            announceBlockTaken(carried, view.contentDOM);
        }
        return;
    }
    takeTextDrag(view, event);
}

/**
 * A press on the cell that missed the editor puts the caret at the end of it.
 *
 * The end rather than the nearest position, because the space being clicked is *below* the text: it
 * is where the next thing typed would go, and it is where a drop into that same space lands — the
 * editor's own answer for a point past its last line is the end of the document.
 *
 * `preventDefault` because the default action of a press on a `<td>` is to start a selection there and
 * blur what was just focused — which is also why the two exclusions matter.
 *
 * **The editor** is the obvious one: its press is CodeMirror's to interpret, and that includes
 * everything mounted inside an embed, which retargets to an element inside `.cm-editor` on its way
 * out of the container's shadow root.
 *
 * **The column boundary** is the one worth writing down. `startColumnDrag` prevents the
 * `pointerdown`, and a prevented `pointerdown` suppresses the compatibility `mousedown` — so this
 * listener is never reached and the exclusion is belt and braces rather than a fix. It is here
 * because that protection is *incidental*: nothing about "the boundary needs its own press" is said
 * by a `preventDefault` whose job is to stop a text selection, and an edit that dropped it would
 * break the resize from thirty lines away.
 */
function onCellPointerDown(rowIndex: number, columnIndex: number, event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (event.button !== 0 || !target || target.closest(".cm-editor, .note-resizer")) {
        return;
    }
    const view = viewAt(rowIndex, columnIndex);
    if (!view) {
        return;
    }
    event.preventDefault();
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
}

function openMenu(kind: "row" | "column", id: string, index: number, event: MouseEvent): void {
    if (menu.value?.kind === kind && menu.value.id === id) {
        menu.value = null;
        return;
    }
    menuGrip = event.currentTarget as HTMLElement;
    menu.value = { kind, id, index };
}

/**
 * A press anywhere else closes it — reka's dismiss layer, which sees through the shadow roots.
 *
 * Except on the grip that opened it: that press is the start of a click `openMenu` reads as "close",
 * and dismissing on the press would have the click open the menu again.
 */
function onOutside(event: CustomEvent<{ originalEvent: Event }>): void {
    if (menuGrip && event.detail.originalEvent.composedPath().includes(menuGrip)) {
        event.preventDefault();
    }
}

type OpenMenu = NonNullable<typeof menu.value>;

/**
 * Runs a menu action against the menu that was open, then closes it.
 *
 * The action is handed the menu rather than reading it, because an action that reached for
 * `menu.value` afterwards would find the null this just wrote.
 *
 * Neither delete asks first: the column stopped asking on 2026-09-25 and the row on 2026-11-24, when
 * a dialog for one axis and none for the other was reported as the inconsistency it was.
 */
function run(action: (open: OpenMenu) => unknown): void {
    const open = menu.value;
    menu.value = null;
    if (open) {
        action(open);
    }
}

/**
 * `v-tip="'Add a row'"` — the shell's tooltip on one of our buttons (`ui.tooltip`).
 *
 * A directive rather than a wrapper component because these are four bare `<button>`s in a table, and
 * wrapping each of them in something would put an element between the `<td>` and the control. The
 * label goes in through a ref so that "Column 3" can become "Column 2" when a column is moved without
 * the tooltip being detached and reattached.
 *
 * The plain `title` attribute is what used to be here, and a native browser tooltip in the middle of
 * an application with a designed one looks exactly like the oversight it is.
 */
const tips = new WeakMap<HTMLElement, { label: Ref<string>; dispose: () => void }>();

const vTip: Directive<HTMLElement, string> = {
    mounted(element, binding) {
        const label = ref(binding.value);
        tips.set(element, { label, dispose: props.ctx.ui.tooltip(element, label) });
    },
    updated(element, binding) {
        const entry = tips.get(element);
        if (entry) {
            entry.label.value = binding.value;
        }
    },
    unmounted(element) {
        tips.get(element)?.dispose();
        tips.delete(element);
    }
};

const ALIGNMENTS: { value: CellAlign; label: string }[] = [
    { value: "left", label: "Left" },
    { value: "center", label: "Centre" },
    { value: "right", label: "Right" }
];

const menuColumn = computed(() =>
    menu.value?.kind === "column" ? columns.value.find((column) => column.id === menu.value?.id) : undefined
);

// --- column widths ---------------------------------------------------------------------------------

/**
 * The proportions the columns divide the grid by, and the boundary you drag to change them.
 *
 * It is the same gesture as the one on the table's outer edge — that one says how wide the whole grid
 * is, this one says how it is shared out — and it is drawn the same way on purpose: the line already
 * on screen *is* the handle, and it lights up under the pointer rather than growing a second line
 * beside itself. The last column has none, because its right edge is the table's edge and belongs to
 * the gesture that resizes the table.
 *
 * Everything is a percentage of the grid (`ColumnMeta.width`), so a table narrowed afterwards keeps
 * the arrangement rather than losing it to arithmetic.
 */
const boundary = ref<string | null>(null);
/** The shares being dragged right now, before anything is written to the document. */
const preview = ref<Record<string, number> | null>(null);

const sized = computed(() => preview.value !== null || columns.value.some((column) => column.width !== undefined));

/**
 * A share as a plain percentage, which is the one form a `<col>` actually honours.
 *
 * `calc((100% - var(--note-table-grip)) * 0.6)` was here first, to keep the shares clear of the column
 * the row grips stand in — arithmetic that is perfectly valid CSS and that Chromium's table layout
 * silently drops on the floor, leaving every column the width it already had. Percentages and lengths
 * are what a column width may be, so the gutter was given a length of its own instead and the browser
 * scaled what was left. The gutter has since left the table altogether — the grips stand beside the
 * scroller, not in it (`.note-table-frame`) — so a share is now simply a share of the grid.
 */
function columnWidth(column: { id: string; width?: number }): string | undefined {
    const value = preview.value?.[column.id] ?? column.width;
    return value === undefined ? undefined : `${value}%`;
}

/** Every data column's width in pixels, read off the first body row. */
function measureColumns(from: HTMLElement): number[] {
    const table = from.closest("table");
    const cells = table?.querySelectorAll<HTMLElement>("tbody tr:first-child td[data-cell]") ?? [];
    return [...cells].map((cell) => cell.getBoundingClientRect().width);
}

// --- the strip of column grips ------------------------------------------------------------------

/**
 * The column grips are a table of their own above the grid's scroller (see `.note-table-frame` in the
 * stylesheet for why), so they have to be told the two things the grid's `<thead>` used to know for
 * free: how wide each column is, and how far the grid has been scrolled.
 *
 * The widths are read off the grid's first row whenever one of its cells changes size — typing, a
 * column added, a boundary dragged — rather than computed from the shares, because a share is a
 * preference the browser weighs against the longest word in the column (see {@link columnWidth}) and
 * only the drawn cell knows how that came out.
 */
const gridTable = ref<HTMLTableElement>();
const stripScroller = ref<HTMLElement>();
const columnPixels = ref<number[] | null>(null);

/** As wide as the grid, so that it scrolls exactly as far. `max-width: none` in the stylesheet. */
const stripWidth = computed(() =>
    columnPixels.value ? { width: `${columnPixels.value.reduce((sum, width) => sum + width, 0)}px` } : undefined
);

function measureStrip(): void {
    const table = gridTable.value;
    if (!table) {
        return;
    }
    const widths = measureColumns(table);
    const known = columnPixels.value;
    // A ResizeObserver answers once per cell; writing the same widths back would re-render the strip
    // once per cell as well.
    if (known && known.length === widths.length && known.every((width, index) => width === widths[index])) {
        return;
    }
    columnPixels.value = widths;
}

/*
 * The first row's cells, observed again whenever the first row or the set of columns changes — the
 * cells are new elements then, and an observer keeps watching the ones it was given. After the DOM has
 * been patched, since it is the patched cells that need watching.
 */
watchEffect(
    (onCleanup) => {
        const table = gridTable.value;
        const first = rows.value[0]?.id;
        const across = columns.value.map((column) => column.id).join();
        if (!table || !editable.value || first === undefined || across === "") {
            return;
        }
        const observer = new ResizeObserver(measureStrip);
        for (const cell of table.querySelectorAll("tbody tr:first-child td[data-cell]")) {
            observer.observe(cell);
        }
        onCleanup(() => observer.disconnect());
    },
    { flush: "post" }
);

/** The grid's viewport, which is reka's element and so is found rather than referenced. */
function gridViewport(): HTMLElement | null {
    return gridTable.value?.closest<HTMLElement>("[data-reka-scroll-area-viewport]") ?? null;
}

/**
 * The strip follows the grid sideways. Listened for in the capture phase on the scroll area's root,
 * since a scroll event does not bubble, and checked against the viewport because a cell can hold an
 * embed with a scroller of its own.
 */
function followGrid(event: Event): void {
    const viewport = gridViewport();
    if (viewport && event.target === viewport && stripScroller.value) {
        stripScroller.value.scrollLeft = viewport.scrollLeft;
    }
}

/**
 * …and the grid follows the strip, which can only move one way: focus. The strip clips rather than
 * scrolls, but a browser still brings a focused element into view in a clipped box, so tabbing to the
 * grip of a column scrolled out of sight moves the strip on its own.
 */
function followStrip(): void {
    const viewport = gridViewport();
    if (viewport && stripScroller.value && viewport.scrollLeft !== stripScroller.value.scrollLeft) {
        viewport.scrollLeft = stripScroller.value.scrollLeft;
    }
}

/**
 * Dragging the boundary after column `index`.
 *
 * The two columns either side of it trade width and everything else is left alone, which is what makes
 * this a boundary rather than a slider: pulling one edge must not ripple down the grid and rearrange
 * columns nobody touched. The first drag on a table that has never been arranged **seeds every column**
 * from the width it currently has, so the numbers start out describing exactly what is on screen and
 * the grid does not jump on the first pixel of movement.
 */
function startColumnDrag(index: number, event: PointerEvent): void {
    if (!editable.value || event.button !== 0) {
        return;
    }
    const grip = event.currentTarget as HTMLElement;
    const pixels = measureColumns(grip);
    const total = pixels.reduce((sum, width) => sum + width, 0);
    const left = pixels[index];
    const right = pixels[index + 1];
    if (total <= 0 || left === undefined || right === undefined) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();

    const ids = columns.value.map((column) => column.id);
    const seed = Object.fromEntries(ids.map((id, at) => [id, ((pixels[at] ?? 0) / total) * 100]));
    const floor = (MIN_COLUMN_SHARE / 100) * total;
    const from = event.clientX;

    const move = (moved: PointerEvent): void => {
        const delta = Math.min(Math.max(moved.clientX - from, floor - left), right - floor);
        preview.value = {
            ...seed,
            [ids[index]!]: ((left + delta) / total) * 100,
            [ids[index + 1]!]: ((right - delta) / total) * 100
        };
    };
    const done = (): void => {
        delete grip.dataset.dragging;
        grip.releasePointerCapture(event.pointerId);
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", done);
        grip.removeEventListener("pointercancel", done);
        const chosen = preview.value;
        preview.value = null;
        if (chosen) {
            setColumnWidths(doc(), chosen);
        }
    };
    grip.dataset.dragging = "";
    grip.setPointerCapture(event.pointerId);
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
}

// --- keyboard navigation ---------------------------------------------------------------------------

/**
 * Moving between cells with the arrow keys, Tab and Shift-Tab.
 *
 * The cell decides *whether* a keystroke means "leave" — only it knows where the caret is in its own
 * text — and this decides where leaving lands. The event is passed along rather than consumed there
 * because the answer may be "nowhere": pressing Up in the top row, or Shift-Tab in the first cell,
 * has to stay the browser's business, or the table becomes a focus trap nobody can get out of.
 */
const root = ref<HTMLElement>();

/**
 * The cells a host may hand the caret to when the user arrows into the table: the first and the last.
 * Read by the embedding document through `data-note-embed-entry`; see `@note/plugin-api`.
 */
function entryEdge(rowIndex: number, columnIndex: number): "start" | "end" | undefined {
    if (rowIndex === 0 && columnIndex === 0) {
        return "start";
    }
    if (rowIndex === rows.value.length - 1 && columnIndex === columns.value.length - 1) {
        return "end";
    }
    return undefined;
}

/**
 * The corners of the grid **proper**, for the ring the host draws around a selected table.
 *
 * The frame below is marked as the extent, and it has to be — it is what the ⋯ button stands
 * beside, and it includes the row grips' gutter, which the button would otherwise cover. It is the wrong
 * shape for a ring: the grips and the strip of column headers above them are invisible until the
 * pointer is on them, so a ring around the whole table is a ring with an empty margin on two sides.
 * The union of these two cells is the grid without them (`EMBED_EXTENT_ATTRIBUTE`).
 *
 * The same two cells as the caret's entry stops, which is not a coincidence — the first place a caret
 * can be and the last are the corners of the content by definition — so they are asked of the one
 * function rather than spelled out a third time.
 */
function gridCorner(rowIndex: number, columnIndex: number): "content" | undefined {
    return entryEdge(rowIndex, columnIndex) ? "content" : undefined;
}

function move(row: number, column: number, step: Step, column0: number, event: KeyboardEvent): void {
    const lastColumn = columns.value.length - 1;
    let target: { row: number; column: number };

    switch (step) {
        case "up":
            target = { row: row - 1, column };
            break;
        case "down":
            target = { row: row + 1, column };
            break;
        case "left":
            target = { row, column: column - 1 };
            break;
        case "right":
            target = { row, column: column + 1 };
            break;
        // Tab runs the grid as one sequence rather than one row, which is what makes it the key for
        // filling a table in: type, Tab, type, Tab, and the end of a row is not a stop.
        case "next":
            target = column < lastColumn ? { row, column: column + 1 } : { row: row + 1, column: 0 };
            break;
        case "previous":
            target = column > 0 ? { row, column: column - 1 } : { row: row - 1, column: lastColumn };
            break;
    }

    // Tab off the last cell grows the table, the way every grid does — the alternative is that the
    // only way to add a row is to reach for the pointer, mid-sentence.
    if (step === "next" && target.row > rows.value.length - 1) {
        if (!editable.value) {
            return;
        }
        event.preventDefault();
        addRow(doc());
        void focusCell(target, step, column0);
        return;
    }
    if (target.row < 0 || target.row > rows.value.length - 1 || target.column < 0 || target.column > lastColumn) {
        // Off the top or the bottom of the grid: tell whatever this table is embedded in, which takes
        // the caret if it has somewhere to put it (`@note/plugin-api`'s embed navigation). Nothing
        // happens when the table stands on its own — the event is fired into a document that is not
        // listening, and the keystroke stays the browser's.
        if (step === "up" || step === "down") {
            const exit = embedExitEvent(step === "up" ? "start" : "end");
            root.value?.dispatchEvent(exit);
            if (exit.defaultPrevented) {
                event.preventDefault();
            }
        }
        return;
    }
    event.preventDefault();
    void focusCell(target, step, column0);
}

/**
 * Puts the caret in the target cell, at the offset the movement implies.
 *
 * Vertical movement keeps the column, horizontal movement enters from the side it came from — the
 * same behaviour as moving through one long text, which is what the grid should feel like. A cell can
 * hold newlines, so "the same column" means the column of the *near* line: the last one coming up,
 * the first one going down.
 */
async function focusCell(target: { row: number; column: number }, step: Step, column0: number): Promise<void> {
    // The row added by Tab does not exist in the DOM until Loro's change has been rendered.
    await nextTick();
    const view = viewAt(target.row, target.column);
    if (!view) {
        return;
    }
    const text = view.state.doc;
    let at: number;
    switch (step) {
        case "left":
        case "previous":
            at = text.length;
            break;
        case "right":
        case "next":
            at = 0;
            break;
        case "up": {
            // Into the last line at the column the caret was in, which is what moving up through a
            // paragraph does and what moving up through a grid should do as well.
            const last = text.line(text.lines);
            at = last.from + Math.min(column0, last.length);
            break;
        }
        case "down": {
            const first = text.line(1);
            at = first.from + Math.min(column0, first.length);
            break;
        }
    }
    view.focus();
    view.dispatch({ selection: { anchor: at } });
}

// --- the chrome ---------------------------------------------------------------------------------

/**
 * Every control is the same square.
 *
 * Explicit width *and* height, and a flex centre for the glyph: padding alone gives each button
 * whatever size its own character happens to have, so `⋮`, `⋯` and `+` came out three different
 * shapes in the same strip. The square is the grip width, which is also the gutter width, so a
 * control never changes the geometry of the grid it sits beside.
 */
const control =
    "inline-flex size-[var(--note-table-grip)] cursor-pointer items-center justify-center rounded-[3px] p-0 text-[0.8rem]/none text-muted-foreground hover:bg-muted hover:text-foreground";

/**
 * Chrome appears when the pointer is on the table, and not before — a table being read should look
 * like a table, with no grips down its side and no `+` hanging off the corner. Opacity rather than
 * `display`, so nothing moves when it fades in: the space was always reserved, which is what stops
 * the grid jumping sideways under the pointer. `group-data-[open]` keeps it up while a menu is open,
 * because the pointer is then on the menu rather than on the table.
 */
const reveal =
    "opacity-0 transition-opacity duration-[120ms] ease-in-out group-hover:opacity-100 group-data-[open]:opacity-100";

/**
 * A grip is the same square, but it needs *its own* row or column hovered rather than the table —
 * revealing all of them at once turns a quiet grid into a dotted margin. "Its own column" means
 * anywhere in the column, cells included; see {@link hoverColumn} for why that takes more than one
 * listener.
 */
const grip = `${control} note-table-grip opacity-0 transition-opacity duration-[120ms] ease-in-out focus-visible:opacity-100`;
</script>

<template>
    <div v-if="!grid" class="select-none p-3 text-[0.9rem] text-muted-foreground">Opening…</div>

    <div
        v-else
        ref="root"
        class="note-table group flex flex-col text-[0.95rem] text-foreground"
        :data-open="menu ? '' : undefined"
        :class="ctx.mode === 'full' && 'h-full min-h-0'"
    >
        <!--
            Both directions are the component now, and they nest: the outer one scrolls the page and
            only in a tab, the inner one scrolls the grid sideways in either mode. Nesting is safe
            because neither is constrained in the other's axis — the inner has no height of its own,
            so its vertical bar never appears, and the outer never sees content wider than itself.

            The inset is on the content rather than on the scroller, so the vertical bar runs the full
            height of the pane instead of stopping an inch short of both ends.
        -->
        <ScrollArea class="min-h-0 flex-1">
            <div
                class="flex flex-col gap-[0.4rem]"
                :class="
                    // A table in a tab of its own is the whole page, and a page's content does not
                    // begin at the window's edge. Embedded it takes the host's margins instead — the
                    // document around it has already decided where the text starts, and a second
                    // inset would step it in twice.
                    ctx.mode === 'full' && 'px-6 py-4'
                "
            >
                <!--
                The grid is as wide as its columns and no wider, so a table embedded in a document
                leaves the right-hand side of the frame it was given empty. Marking it says how far
                the table really reaches, and the host brings its ⋯ button in to that edge rather than
                leaving it out in the empty part (`EMBED_EXTENT_ATTRIBUTE`). The frame and not the
                `<table>`, because the grips stand in a gutter beside the grid rather than in it, and
                the button has to clear them. The table always fills its scroller, so the frame is
                the strip, the grid and the gutter and nothing else. Where the *ring* goes is a
                different question with a different answer, two corner cells below.
            -->
                <div class="note-table-frame" data-note-embed-extent>
                    <!--
                    The column grips, in a strip of their own above the scroller rather than in the
                    grid's `<thead>`, so that the scroller is the grid and nothing else and can round
                    its corners (`.note-table-frame` in the stylesheet). It is a table of the same
                    columns at the widths the grid measured, and it is moved sideways with the grid.
                -->
                    <div v-if="editable" class="note-table-strip">
                        <div ref="stripScroller" class="note-table-strip-scroll" @scroll="followStrip">
                            <table :style="stripWidth">
                                <colgroup v-if="columnPixels">
                                    <col
                                        v-for="(width, index) in columnPixels"
                                        :key="columns[index]?.id ?? index"
                                        :style="{ width: `${width}px` }"
                                    />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th
                                            v-for="(column, index) in columns"
                                            :key="column.id"
                                            class="h-[var(--note-table-grip)] text-center"
                                            @mouseenter="hoverColumn = column.id"
                                            @mouseleave="hoverColumn = null"
                                        >
                                            <button
                                                v-tip="`Column ${index + 1}`"
                                                type="button"
                                                :class="[
                                                    grip,
                                                    hoverColumn === column.id || hotColumn === column.id
                                                        ? 'opacity-100'
                                                        : ''
                                                ]"
                                                :aria-label="`Column ${index + 1}`"
                                                @mouseenter="gripColumn = column.id"
                                                @mouseleave="gripColumn = null"
                                                @click="openMenu('column', column.id, index, $event)"
                                            >
                                                ⋯
                                            </button>
                                        </th>
                                    </tr>
                                </thead>
                            </table>
                        </div>
                        <button
                            v-tip="'Add a column'"
                            type="button"
                            class="note-table-addcolumn"
                            :class="[control, reveal]"
                            aria-label="Add a column"
                            @click="addColumn(doc())"
                        >
                            +
                        </button>
                    </div>

                    <ScrollArea class="note-table-grid w-full" @scroll.capture="followGrid">
                        <table ref="gridTable">
                            <!-- The shares, when somebody has arranged them. A `<colgroup>` rather than a
                         width on each `<td>`: a column is one thing and its width is said once, and the
                         row grips' column has no width to give it — its grips stand in the gutter.
                         Absent entirely until the first drag, so an untouched table is still as wide as
                         its content and no wider. -->
                            <colgroup v-if="sized">
                                <col
                                    v-for="column in columns"
                                    :key="column.id"
                                    :style="{ width: columnWidth(column) }"
                                />
                            </colgroup>

                            <tbody>
                                <tr
                                    v-for="(row, rowIndex) in rows"
                                    :key="row.id"
                                    @mouseenter="hoverRow = row.id"
                                    @mouseleave="hoverRow = null"
                                >
                                    <td
                                        v-for="(column, columnIndex) in columns"
                                        :key="column.id"
                                        :data-cell="`${rowIndex}-${columnIndex}`"
                                        :data-note-embed-entry="entryEdge(rowIndex, columnIndex)"
                                        :data-note-embed-extent="gridCorner(rowIndex, columnIndex)"
                                        :class="{
                                            'note-table-head': headerRow && rowIndex === 0,
                                            'note-table-hot': hotColumn === column.id || hotRow === row.id,
                                            // The four corners of the grid, named so the stylesheet can round
                                            // them. Named here rather than found with `:first-child` because the
                                            // last cell in a row is not the last `<td>` — the row's grip is.
                                            'note-table-corner-tl': rowIndex === 0 && columnIndex === 0,
                                            'note-table-corner-tr':
                                                rowIndex === 0 && columnIndex === columns.length - 1,
                                            'note-table-corner-bl': rowIndex === rows.length - 1 && columnIndex === 0,
                                            'note-table-corner-br':
                                                rowIndex === rows.length - 1 && columnIndex === columns.length - 1
                                        }"
                                        @mouseenter="hoverColumn = column.id"
                                        @mouseleave="hoverColumn = null"
                                        @mousedown="onCellPointerDown(rowIndex, columnIndex, $event)"
                                        @dragover="onCellDragOver(rowIndex, columnIndex, $event)"
                                        @dragleave="onCellDragLeave(rowIndex, columnIndex, $event)"
                                        @drop="onCellDrop(rowIndex, columnIndex, $event)"
                                    >
                                        <TableCell
                                            :doc="doc()"
                                            :row-id="row.id"
                                            :column-id="column.id"
                                            :align="column.align"
                                            :header="headerRow && rowIndex === 0"
                                            :editable="editable"
                                            :embed="embed"
                                            :commands="cellCommands"
                                            :host-extensions="cellExtensions"
                                            @move="
                                                (step, column0, event) =>
                                                    move(rowIndex, columnIndex, step, column0, event)
                                            "
                                        />

                                        <!-- The boundary with the next column, on the grid line that is already
                                 drawn there. One per cell rather than one per column, because a cell
                                 is the only element in a table that a full-height overlay can be
                                 positioned inside; they line up into a single edge, and share the
                                 hover so the whole edge lights up rather than the row you happen to
                                 be beside. The last column has none — its edge resizes the table. -->
                                        <span
                                            v-if="editable && columnIndex < columns.length - 1"
                                            class="note-resizer note-resizer--edge"
                                            :data-on="boundary === column.id || undefined"
                                            @pointerenter="boundary = column.id"
                                            @pointerleave="boundary = null"
                                            @pointerdown="startColumnDrag(columnIndex, $event)"
                                            @dblclick.prevent="clearColumnWidths(doc())"
                                        ></span>
                                    </td>

                                    <td v-if="editable" class="note-table-rowgrip">
                                        <button
                                            v-tip="`Row ${rowIndex + 1}`"
                                            type="button"
                                            :class="[
                                                grip,
                                                hoverRow === row.id || hotRow === row.id ? 'opacity-100' : ''
                                            ]"
                                            :aria-label="`Row ${rowIndex + 1}`"
                                            @mouseenter="gripRow = row.id"
                                            @mouseleave="gripRow = null"
                                            @click="openMenu('row', row.id, rowIndex, $event)"
                                        >
                                            ⋮
                                        </button>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                        <ScrollBar orientation="horizontal" />
                    </ScrollArea>
                </div>

                <div
                    v-if="editable"
                    class="flex items-center gap-2 text-[0.8rem] text-muted-foreground focus-within:opacity-100"
                    :class="reveal"
                >
                    <button
                        v-tip="'Add a row'"
                        type="button"
                        :class="control"
                        aria-label="Add a row"
                        @click="addRow(doc())"
                    >
                        +
                    </button>
                    <Label class="flex cursor-pointer items-center gap-[0.3rem] font-normal">
                        <Checkbox :model-value="headerRow" @update:model-value="setHeaderRow(doc(), !headerRow)" />
                        Header row
                    </Label>
                </div>

                <!-- One menu for both axes; the labels are the only difference. -->
                <Popover :open="menu !== null" @update:open="(open: boolean) => !open && (menu = null)">
                    <PopoverAnchor :reference="menuAnchor" />
                    <PopoverContent
                        v-if="menu"
                        class="flex w-auto min-w-36 flex-col rounded-lg p-1 text-left shadow-[0_8px_24px_rgb(0_0_0/12%)]"
                        side="bottom"
                        align="start"
                        :side-offset="2"
                        :collision-padding="16"
                        @open-auto-focus.prevent
                        @interact-outside="onOutside"
                    >
                        <template v-if="menu.kind === 'row'">
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                @click="run((open) => addRow(doc(), open.index))"
                                >Insert above</Button
                            >
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                @click="run((open) => addRow(doc(), open.index + 1))"
                                >Insert below</Button
                            >
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                :disabled="menu.index === 0"
                                @click="run((open) => moveRow(doc(), open.index, open.index - 1))"
                            >
                                Move up
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                :disabled="menu.index === rows.length - 1"
                                @click="run((open) => moveRow(doc(), open.index, open.index + 1))"
                            >
                                Move down
                            </Button>
                            <div class="my-1 h-px bg-border"></div>
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start text-destructive"
                                type="button"
                                @click="run((open) => removeRow(doc(), open.id))"
                            >
                                Delete row
                            </Button>
                        </template>

                        <template v-else>
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                @click="run((open) => addColumn(doc(), open.index))"
                                >Insert left</Button
                            >
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                @click="run((open) => addColumn(doc(), open.index + 1))"
                                >Insert right</Button
                            >
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                :disabled="menu.index === 0"
                                @click="run((open) => moveColumn(doc(), open.index, open.index - 1))"
                            >
                                Move left
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start"
                                type="button"
                                :disabled="menu.index === columns.length - 1"
                                @click="run((open) => moveColumn(doc(), open.index, open.index + 1))"
                            >
                                Move right
                            </Button>
                            <div class="my-1 h-px bg-border"></div>
                            <Button
                                v-for="option in ALIGNMENTS"
                                :key="option.value"
                                variant="ghost"
                                size="sm"
                                type="button"
                                class="justify-start"
                                :class="{ 'note-table-menu-on': (menuColumn?.align ?? 'left') === option.value }"
                                @click="run((open) => setAlign(doc(), open.id, option.value))"
                            >
                                {{ option.label }}
                            </Button>
                            <!-- A width is set by dragging an edge, and no drag gets back to "however wide the
                     text needs" — that is not a position the handle has. So the menu says it. -->
                            <template v-if="sized">
                                <div class="my-1 h-px bg-border"></div>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    class="justify-start"
                                    type="button"
                                    @click="run(() => clearColumnWidths(doc()))"
                                >
                                    Fit columns to content
                                </Button>
                            </template>
                            <div class="my-1 h-px bg-border"></div>
                            <Button
                                variant="ghost"
                                size="sm"
                                class="justify-start text-destructive"
                                type="button"
                                @click="run((open) => removeColumn(doc(), open.id))"
                            >
                                Delete column
                            </Button>
                        </template>
                    </PopoverContent>
                </Popover>
            </div>
        </ScrollArea>
    </div>
</template>
