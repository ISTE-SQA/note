<script setup lang="ts">
import { MarkdownView } from "@note/editor-document/render";
import { Button } from "@note/ui/button";
import { copyText } from "@note/ui/lib/clipboard";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import { computed, ref } from "vue";
import { formatSize } from "../lib/config";
import { fenced, TEXT_PREVIEW_BYTES, type TextFormat } from "../lib/text";

/**
 * A text file, drawn: markdown rendered, source highlighted, anything else preformatted.
 *
 * Both of the first two are `MarkdownView` from `@note/editor-document/render`, the renderer every
 * agent answer, embed and export already goes through — so a `.md` here looks as it does in a chat,
 * and a `.py` is a fenced block and gets `CodeBlock`'s highlighting: CodeMirror's grammars from
 * `@codemirror/language-data`, each fetched the first time a file in that language is opened, and
 * coloured by the `--cm-note-*` tokens the shell sets for light and dark. No second highlighter and
 * no second palette.
 *
 * Behind a dynamic import in `FileView`, so a file container that is a picture does not carry the
 * markdown parser.
 */
const props = defineProps<{
    text: string;
    format: TextFormat;
    truncated: boolean;
    size: number;
    downloadUrl: string;
    filename: string;
}>();

const source = computed(() =>
    props.format.kind === "markdown"
        ? props.text
        : props.format.kind === "code"
          ? fenced(props.text, props.format.language)
          : ""
);

const label = computed(() =>
    props.format.kind === "code" ? props.format.language : props.format.kind === "markdown" ? "Markdown" : "Text"
);

const copied = ref<boolean>();
let settle: ReturnType<typeof setTimeout> | undefined;

async function copy(): Promise<void> {
    clearTimeout(settle);
    copied.value = await copyText(props.text);
    settle = setTimeout(() => (copied.value = undefined), 1200);
}
</script>

<template>
    <div class="note-file-text flex min-h-0 min-w-0 flex-1 flex-col gap-2" :data-format="format.kind">
        <div
            class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem] text-muted-foreground [:host([data-phone])_&]:px-3"
        >
            <span data-testid="file-text-language">{{ label }}</span>
            <span v-if="truncated" data-testid="file-text-truncated">
                Showing the first {{ formatSize(TEXT_PREVIEW_BYTES) }} of {{ formatSize(size) }} ·
                <a class="text-inherit underline" :href="downloadUrl" :download="filename">download</a> for the rest
            </span>
            <Button class="ms-auto" variant="ghost" size="sm" type="button" data-testid="file-text-copy" @click="copy">
                {{ copied === undefined ? "Copy" : copied ? "Copied" : "Could not copy" }}
            </Button>
        </div>
        <!--
            One scroller for both directions when it is source: a long line moves the whole block
            sideways, with the bar at the bottom of the pane rather than at the bottom of a file
            thousands of lines long. Markdown and plain text wrap, so they only ever scroll down.
        -->
        <ScrollArea class="min-h-0 flex-1" data-testid="file-text">
            <MarkdownView v-if="format.kind !== 'plain'" :source="source" />
            <pre
                v-else
                class="m-0 font-mono text-[0.8125rem] leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere] [:host([data-phone])_&]:px-3"
                data-testid="file-text-plain"
                >{{ text }}</pre>
            <ScrollBar v-if="format.kind === 'code'" orientation="horizontal" />
        </ScrollArea>
    </div>
</template>
