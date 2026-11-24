<script lang="ts">
/** Where a keystroke that leaves a cell is trying to go. `next`/`previous` are Tab and Shift-Tab. */
export type Step = "up" | "down" | "left" | "right" | "next" | "previous";
</script>

<script setup lang="ts">
import { cellTextContainer, pasteCells, type CellAlign } from "../lib/model";
import { pastedGrid } from "../lib/pasted-grid";
import { NoteEditor, SETUP_ORIGIN, type EmbedRenderer } from "@note/editor-document";
import type { SlashCommand } from "@note/editor-document";
import { EditorView } from "@codemirror/view";
import { Prec, type Extension } from "@codemirror/state";
import type { LoroDoc, LoroText } from "loro-crdt";
import { computed } from "vue";

/**
 * One cell — **a document, in a box the width of a column** (ADR 0072).
 *
 * It used to be a `<textarea>`, and the reasoning for that was sound: the browser gives back exactly
 * the characters typed, so a pipe is a pipe and a newline is a newline with nothing escaped anywhere.
 * What it cost was everything a cell could not then be. A caption above a diagram was the ceiling,
 * because text was the only kind of thing a cell could hold.
 *
 * So the cell is now the same editor the document plugin mounts, bound to the cell's own `LoroText`
 * rather than to a container's `CONTENT`. Everything that can go into a document goes here:
 * headings, lists, task lists, code blocks with highlighting, quotes, links — and a **container**,
 * embedded, through the slash menu or a drag from the sidebar. None of it was built here; it is the
 * editor, pointed somewhere else.
 *
 * Editing is still per cell by construction, and merges per character: the text is a `LoroText` of
 * its own, so two people in two cells of the same row never touch the same container.
 *
 * **No presence.** A cell has no colleague's caret in it, which is what it had before as well — the
 * host does not pass one down. The reason it *could* not used to be that the remote-cursor plugin
 * published under one key per document, so a grid of cells would have been a hundred publishers
 * overwriting each other; since ADR 0075 only the focused editor publishes, so that objection is
 * gone and what is left is that nobody has wired it up or looked at it.
 */
const props = defineProps<{
    doc: LoroDoc;
    rowId: string;
    columnId: string;
    align?: CellAlign;
    header: boolean;
    editable: boolean;
    /** How an embedded container is drawn — the host's `ctx.ui.embed`. */
    embed?: EmbedRenderer;
    /** The slash menu: `/table`, `/embed`, `/reference`, aimed at the table container. */
    commands?: SlashCommand[];
    /** The host's own extensions — the drop handler, the block grips. */
    hostExtensions?: Extension[];
}>();

const emit = defineEmits<{ move: [step: Step, column: number, event: KeyboardEvent] }>();

/**
 * Which text this editor is over. A function rather than a value, because the binding wants to be
 * able to re-read it, and because the container may not exist until the first time it is asked for.
 */
// `SETUP_ORIGIN`, because making a cell's text is what mounting an editor over it costs, not an edit
// somebody made: without it a three-by-three table put one undo step per cell on the page's stack
// before anybody had typed (ADR 0084).
const textOf = (doc: LoroDoc): LoroText => cellTextContainer(doc, props.rowId, props.columnId, SETUP_ORIGIN);

/**
 * Whether a keystroke means "move on", and in which direction.
 *
 * The cell answers this because only it knows where the caret is; the *grid* decides where the
 * movement lands, and whether there is anywhere to land at all — so the event travels with the
 * request rather than being consumed here, and the grid calls `preventDefault` only once something
 * has actually moved. Shift-Tab in the first cell therefore still leaves the table.
 *
 * **`defaultPrevented` is how the answer comes back.** Vue's emit is synchronous, so by the time it
 * returns the grid has either moved and prevented the event or done neither — and this handler has
 * to report that to CodeMirror, or Tab would move to the next cell *and* indent the one it left.
 *
 * Up and down step out only from the first and last line: inside a multi-line cell they move through
 * it like any other editor. Lines are the document's, not what wrapped on screen, which is the same
 * approximation the textarea made and is right for a cell that holds a value rather than an essay.
 */
function onKeydown(event: KeyboardEvent, view: EditorView): boolean {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        return false;
    }
    const { state } = view;
    const range = state.selection.main;
    const line = state.doc.lineAt(range.head);
    const column = range.head - line.from;

    if (event.key === "Tab") {
        emit("move", event.shiftKey ? "previous" : "next", column, event);
        return event.defaultPrevented;
    }
    // Shift means "select", not "navigate", and a selection being extended is not a caret at an edge.
    if (event.shiftKey || !range.empty) {
        return false;
    }

    let step: Step | undefined;
    if (event.key === "ArrowLeft" && range.head === 0) {
        step = "left";
    } else if (event.key === "ArrowRight" && range.head === state.doc.length) {
        step = "right";
    } else if (event.key === "ArrowUp" && line.number === 1) {
        step = "up";
    } else if (event.key === "ArrowDown" && line.number === state.doc.lines) {
        step = "down";
    }
    if (!step) {
        return false;
    }
    emit("move", step, column, event);
    return event.defaultPrevented;
}

/**
 * A markdown table pasted into a cell fills the grid from this cell rightwards and down, growing the
 * table only as far as it runs past the edge — what a spreadsheet does with a pasted range.
 *
 * Kept as text it was a block of pipes in one cell that nothing would ever convert: the page's
 * importer runs over the page, not inside a cell. Anything that is not a whole table is the editor's.
 */
function onPaste(event: ClipboardEvent): boolean {
    const cells = props.editable ? pastedGrid(event.clipboardData?.getData("text/plain") ?? "") : null;
    if (!cells || !pasteCells(props.doc, { rowId: props.rowId, columnId: props.columnId }, cells)) {
        return false;
    }
    event.preventDefault();
    return true;
}

const extensions = computed<Extension[]>(() => [
    /**
     * **Highest precedence**, or Tab never arrives.
     *
     * `editorSetup` ends with `keymap.of([...defaultKeymap, indentWithTab])`, and among handlers of
     * equal precedence CodeMirror runs the earlier extension first — so Tab indented the cell and the
     * grid never heard about it. At the top of the stack this sees every key first, and returns false
     * for everything it does not act on, which is nearly all of them.
     */
    Prec.highest(EditorView.domEventHandlers({ keydown: onKeydown, paste: onPaste })),
    // The cell is as tall as its content and no taller. In `style.css` rather than in a theme here:
    // a CodeMirror theme is one class deep and loses the tie against `.cm-note-host .cm-content`,
    // which is the rule that has to be beaten.
    ...(props.hostExtensions ?? [])
]);
</script>

<template>
    <div
        class="note-table-cell flex max-w-[26rem] min-w-28 flex-col gap-[0.35rem] px-[0.45rem] py-[0.3rem]"
        :class="header && 'font-semibold'"
        :style="{ textAlign: align ?? 'left' }"
    >
        <NoteEditor
            :doc="doc"
            :text-of="textOf"
            :readonly="!editable"
            :embed="embed"
            :commands="commands"
            :extensions="extensions"
            :aria-label="header ? 'Column heading' : 'Cell'"
        />
    </div>
</template>
