<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { containersById } from "@/state/containers";
import { documentCodeBlocks, type DocumentCodeBlock } from "@note/editor-model";
import { MarkdownView } from "@note/editor-document/render";
import type { RenderMode } from "@note/protocol";
import { computed } from "vue";
import OpenDocumentButton from "./OpenDocumentButton.vue";
import { followOwningDocument, owningDocumentState } from "./owning-document";
import PartOfDocumentDenied from "./PartOfDocumentDenied.vue";

/**
 * A **fenced code block** of a document (ADR 0084), as a container in its own right.
 *
 * Sibling of `SectionView` in every way that matters, and for the same reason: the platform derives
 * these rows itself in `DocumentProjection`, so the type must be readable without any plugin bundle
 * being installed. What differs is only how the range is found — a section is located by its place in
 * the outline, a code block by its place among the document's fences.
 *
 * **It renders, and does not edit.** The characters belong to the document above it, and two editors
 * bound to overlapping ranges of one `LoroText` are two carets over one document. Editing means
 * opening the page, which the link at the top does — the same rule a section follows.
 */
const props = defineProps<{ containerId: string; mode: RenderMode }>();

/** The nearest ancestor that is neither a code block nor a section — the document the text belongs to. */
const owning = owningDocumentState();
const { documentId, source, failure, denied } = owning;

const container = computed(() => containersById.get(props.containerId));

/**
 * Which of the document's fences this is.
 *
 * An **index**, where a section stores a path, because the two say the same thing about different
 * structures: a code block has no nesting to describe, only an order to be found in. Recomputed
 * against a freshly parsed document on every change rather than stored as offsets, which are invalid
 * the moment anybody types above them.
 */
const index = computed<number | undefined>(() => {
    const config = container.value?.config as { index?: unknown } | null | undefined;
    return typeof config?.index === "number" ? config.index : undefined;
});

const block = computed<DocumentCodeBlock | undefined>(() =>
    !source.value || index.value === undefined ? undefined : documentCodeBlocks(source.value)[index.value]
);

/**
 * The block, put back as markdown.
 *
 * Rendered rather than shown as plain text, so it arrives with the highlighting, the copy button and
 * the theme every other code block in the product has — one component, `CodeBlock.vue`, wherever a
 * fence is drawn. The fence is rebuilt rather than sliced out of the source so that a block written
 * with `~~~` or with more than three backticks still renders as one.
 */
const fenced = computed(() => (block.value ? `\`\`\`${block.value.language}\n${block.value.code}\n\`\`\`` : ""));

/*
 * A code block's row is the platform's own projection of the document above it (ADR 0011), written
 * after the fence was typed and delivered on the change feed — so the walk can run against a copy
 * that has not been told about it yet. Without this the answer taken in that moment was kept, and the
 * block said the document was not shared until the tab was reloaded. See `owning-document.ts`.
 */
followOwningDocument(owning, {
    containerId: () => props.containerId,
    partOfDocument: (type) => type === "document.section" || type === "document.code",
    notFound: "This code block's document could not be found.",
    notOpened: "This code block could not be opened.",
    logMessage: "failed to open the document behind a code block"
});
</script>

<template>
    <ScrollArea class="note-code-container h-full" data-testid="code-view" :data-mode="mode">
        <!--
            A grant that names this row and nothing above it. The document holds the text, so there
            is nothing here to draw — and the useful thing to say is which of the two the reader
            needs, because "share the document, not the code block" is a sentence they can act on.
        -->
        <PartOfDocumentDenied v-if="denied" noun="code block" data-testid="code-denied" />
        <p v-else-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
        <!--
            A block whose index no longer resolves is one whose document has just been edited: the row
            is a settle behind the text, exactly as a section's is. It corrects itself.
        -->
        <p v-else-if="!block" class="p-4 text-sm text-muted-foreground">
            This code block is no longer in its document.
        </p>
        <template v-else>
            <OpenDocumentButton
                v-if="mode === 'full' && documentId"
                :document-id="documentId"
                data-testid="code-open-document"
            />
            <MarkdownView class="px-4 py-3" :source="fenced" />
        </template>
    </ScrollArea>
</template>
