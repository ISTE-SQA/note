<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { logger } from "@/lib/logger";
import { documents } from "@/lib/document";
import { containersById, ensureContainer } from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { documentCodeBlocks, type DocumentCodeBlock } from "@note/editor-model";
import { documentText } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import type { RenderMode } from "@note/protocol";
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";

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
const documentId = ref<string>();
const source = ref("");
const failure = ref<string>();
const lease = shallowRef<{ release: () => void }>();
let stopUpdates: (() => void) | undefined;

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

async function findDocument(): Promise<string | undefined> {
    let current = containersById.get(props.containerId) ?? (await ensureContainer(props.containerId));
    // Bounded rather than trusting the data, as `SectionView` is: a cycle would be a tree the server
    // refuses to write, and hanging the tab over it is worse than showing nothing.
    for (let hops = 0; hops < 32 && current.parentId; hops += 1) {
        const parent = containersById.get(current.parentId) ?? (await ensureContainer(current.parentId));
        if (parent.type !== "document.section" && parent.type !== "document.code") {
            return parent.id;
        }
        current = parent;
    }
    return undefined;
}

function close(): void {
    stopUpdates?.();
    stopUpdates = undefined;
    lease.value?.release();
    lease.value = undefined;
}

watch(
    () => props.containerId,
    async () => {
        close();
        failure.value = undefined;
        source.value = "";
        try {
            const owner = await findDocument();
            if (!owner) {
                failure.value = "This code block's document could not be found.";
                return;
            }
            documentId.value = owner;
            const opened = documents.open(owner);
            lease.value = opened;
            await opened.handle.ready;
            const content = documentText(opened.handle.doc);
            source.value = content.toString();
            stopUpdates = opened.handle.onRemoteUpdate(() => {
                source.value = content.toString();
            });
        } catch (error) {
            failure.value = "This code block could not be opened.";
            logger.warn("failed to open the document behind a code block", props.containerId, error);
        }
    },
    { immediate: true }
);

onBeforeUnmount(close);
</script>

<template>
    <ScrollArea class="note-code-container h-full" data-testid="code-view" :data-mode="mode">
        <p v-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
        <!--
            A block whose index no longer resolves is one whose document has just been edited: the row
            is a settle behind the text, exactly as a section's is. It corrects itself.
        -->
        <p v-else-if="!block" class="p-4 text-sm text-muted-foreground">
            This code block is no longer in its document.
        </p>
        <template v-else>
            <button
                v-if="mode === 'full' && documentId"
                type="button"
                class="px-4 pt-3 text-xs text-muted-foreground hover:text-foreground hover:underline"
                data-testid="code-open-document"
                @click="openContainer(documentId)"
            >
                Open the whole document
            </button>
            <MarkdownView class="px-4 py-3" :source="fenced" />
        </template>
    </ScrollArea>
</template>
