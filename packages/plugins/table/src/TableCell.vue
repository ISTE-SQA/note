<script setup lang="ts">
import CellEmbed from "./CellEmbed.vue";
import { removeBlock, setCellText, type CellAlign, type CellBlock } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import type { LoroDoc } from "loro-crdt";
import { computed, nextTick, onMounted, ref, watch } from "vue";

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
    ctx: ContainerContext;
    doc: LoroDoc;
    rowId: string;
    columnId: string;
    blocks: CellBlock[];
    align?: CellAlign;
    header: boolean;
    editable: boolean;
}>();

const textBlock = computed(() => props.blocks.find((block) => block.kind === "text"));
const text = computed(() => (textBlock.value?.kind === "text" ? textBlock.value.text : ""));
const embeds = computed(() =>
    props.blocks.filter((block): block is Extract<CellBlock, { kind: "embed" }> => block.kind === "embed")
);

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

function resize(): void {
    const element = field.value;
    if (element) {
        element.style.height = "0";
        element.style.height = `${element.scrollHeight}px`;
    }
}

onMounted(resize);

function commit(): void {
    if (props.editable) {
        setCellText(props.doc, props.rowId, props.columnId, textBlock.value?.id ?? null, draft.value);
    }
}

function onInput(): void {
    resize();
    commit();
}
</script>

<template>
    <div class="note-table-cell" :class="{ 'note-table-cell-header': header }">
        <textarea
            ref="field"
            v-model="draft"
            class="note-table-field"
            rows="1"
            spellcheck="false"
            :readonly="!editable"
            :style="{ textAlign: align ?? 'left' }"
            :aria-label="header ? 'Column heading' : 'Cell'"
            @input="onInput"
            @focus="focused = true"
            @blur="
                focused = false;
                commit();
            "
        ></textarea>

        <div v-for="block in embeds" :key="block.id" class="note-table-embed">
            <CellEmbed :ctx="ctx" :container-id="block.containerId" />
            <button
                v-if="editable"
                class="note-table-embed-remove"
                type="button"
                title="Remove this embed"
                @click="removeBlock(doc, rowId, columnId, block.id)"
            >
                ×
            </button>
        </div>
    </div>
</template>
