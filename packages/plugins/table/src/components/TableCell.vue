<script lang="ts">
/** Where a keystroke that leaves a cell is trying to go. `next`/`previous` are Tab and Shift-Tab. */
export type Step = "up" | "down" | "left" | "right" | "next" | "previous";
</script>

<script setup lang="ts">
import { setCellText, type CellAlign, type CellBlock } from "../lib/model";
import type { LoroDoc } from "loro-crdt";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

/**
 * One cell.
 *
 * The text is a `<textarea>`, and that is the whole reason nothing here needs escaping: the browser
 * gives back exactly the characters typed, with no markup in between for anything to be ambiguous
 * about. A pipe is a pipe and a newline is a newline. It grows with its content, so a cell is as tall
 * as what is in it rather than clipping.
 *
 * Editing is per cell by construction. A cell owns one field over one `LoroText`, so two people in
 * two cells of the same row never touch the same container — which is the thing a markdown table
 * cannot offer, because there both cells are spans of one line.
 */
const props = defineProps<{
    doc: LoroDoc;
    rowId: string;
    columnId: string;
    blocks: CellBlock[];
    align?: CellAlign;
    header: boolean;
    editable: boolean;
}>();

const textBlock = computed(() => props.blocks.find((block) => block.kind === "text"));
const text = computed(() => textBlock.value?.text ?? "");

const draft = ref(text.value);
const field = ref<HTMLTextAreaElement>();
const focused = ref(false);

/**
 * While the field has focus the document must not write back into it: a colleague's keystroke would
 * otherwise reset the value and put the caret at the end mid-word. Loro has already merged the
 * change either way — this only decides when the merged text is safe to show.
 */
watch(text, (value) => {
    if (!focused.value && value !== draft.value) {
        draft.value = value;
        void nextTick(resize);
    }
});

/**
 * How tall the field is: as tall as its text.
 *
 * `field-sizing: content` is on the element and does exactly this, in the browsers that have it —
 * which is Chromium and, at the time of writing, nowhere else. So the height is also measured here,
 * and the measurement wins where both are present. It is the same answer either way.
 *
 * **What it has to do, and did not, is re-measure when the column changes width.** It ran on mount and
 * on input and at no other moment, so narrowing a column left every cell at the height it needed when
 * the column was wide, with the lines that had appeared underneath clipped by `overflow: hidden`. From
 * outside that reads as text that refuses to wrap — which is how it was reported, the day columns
 * became draggable.
 *
 * Only the width is watched. Reacting to the height would be reacting to the change this makes itself.
 */
function resize(): void {
    const element = field.value;
    if (element) {
        element.style.height = "0";
        element.style.height = `${element.scrollHeight}px`;
    }
}

onMounted(() => {
    resize();
    const element = field.value;
    if (!element) {
        return;
    }
    let seen = element.getBoundingClientRect().width;
    const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? seen;
        if (width === seen) {
            return;
        }
        seen = width;
        resize();
    });
    observer.observe(element);
    onBeforeUnmount(() => observer.disconnect());
});

function commit(): void {
    if (props.editable) {
        setCellText(props.doc, props.rowId, props.columnId, textBlock.value?.id ?? null, draft.value);
    }
}

function onInput(): void {
    resize();
    commit();
}

/**
 * Whether a keystroke means "move on", and in which direction.
 *
 * The cell answers this because only it knows where the caret is; the *grid* decides where the
 * movement lands, and whether there is anywhere to land at all — hence the event travelling with the
 * request instead of being consumed here. Nothing is prevented until something has actually moved, so
 * Shift-Tab in the first cell still leaves the table and Left at its start still does nothing visible.
 *
 * A cell is a `<textarea>` and may hold newlines, so up and down step out only from the first and last
 * line of the text — inside a multi-line cell they move through it like any other field. Lines are
 * counted by newline rather than by what wrapped on screen: a cell caps at 26rem and holds a value
 * rather than a paragraph, so the two agree in every case worth optimising for, and the caret's visual
 * position cannot be read out of a textarea without mirroring its content into a hidden element.
 */
const emit = defineEmits<{ move: [step: Step, column: number, event: KeyboardEvent] }>();

function onKeydown(event: KeyboardEvent): void {
    const element = field.value;
    if (!element || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        return;
    }
    const start = element.selectionStart ?? 0;
    const value = element.value;
    // The column the caret sits at within its own line, so that moving up or down through the grid
    // keeps its place the way moving through a paragraph does.
    const column = start - (value.lastIndexOf("\n", start - 1) + 1);

    if (event.key === "Tab") {
        emit("move", event.shiftKey ? "previous" : "next", column, event);
        return;
    }
    // Shift means "select", not "navigate", and a selection being extended is not a caret at an edge.
    if (event.shiftKey || start !== (element.selectionEnd ?? 0)) {
        return;
    }

    if (event.key === "ArrowLeft" && start === 0) {
        emit("move", "left", column, event);
    } else if (event.key === "ArrowRight" && start === value.length) {
        emit("move", "right", column, event);
    } else if (event.key === "ArrowUp" && !value.slice(0, start).includes("\n")) {
        emit("move", "up", column, event);
    } else if (event.key === "ArrowDown" && !value.slice(start).includes("\n")) {
        emit("move", "down", column, event);
    }
}
</script>

<template>
    <div class="flex max-w-[26rem] min-w-28 flex-col gap-[0.35rem] px-[0.45rem] py-[0.3rem]">
        <textarea
            ref="field"
            v-model="draft"
            class="note-table-field field-sizing-content min-h-[1.5em] w-full resize-none overflow-hidden border-none bg-transparent leading-[1.45] outline-none"
            :class="header && 'font-semibold'"
            rows="1"
            spellcheck="false"
            :readonly="!editable"
            :style="{ textAlign: align ?? 'left' }"
            :aria-label="header ? 'Column heading' : 'Cell'"
            @input="onInput"
            @keydown="onKeydown"
            @focus="focused = true"
            @blur="
                focused = false;
                commit();
            "
        ></textarea>
    </div>
</template>
