<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { Lock } from "@lucide/vue";
import { logger } from "@/lib/logger";
import { documents } from "@/lib/document";
import { containersById, findContainer } from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { documentCodeBlocks, type DocumentCodeBlock } from "@note/editor-model";
import { documentText } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import type { Container, RenderMode } from "@note/protocol";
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
/** The document above this one is not this reader's to open. Its own state, because it is not a fault. */
const denied = ref(false);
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

/**
 * The document this belongs to, or why there is none to be had.
 *
 * `"denied"` is a real answer and not a failure: a grant can name this row — one written before the
 * dialog stopped offering it, or by hand — and the text is still in a document nobody has shared, so
 * the walk stops at a parent that is simply not there for this reader. It is asked for through
 * `findContainer`, which uses the batch route: a refusal comes back as an id that is missing from the
 * answer rather than as a 404 in the console (ADR 0059).
 */
async function findDocument(): Promise<string | "denied" | undefined> {
    // Typed explicitly: `parent` below is derived from it and it from `parent`, which without an
    // annotation is a circular inference rather than a type.
    stoppedAt.value = undefined;
    let current: Container | undefined =
        containersById.get(props.containerId) ?? (await findContainer(props.containerId));
    if (!current) {
        stoppedAt.value = props.containerId;
        return "denied";
    }
    // Bounded rather than trusting the data: a cycle here would be a tree the server refuses to
    // write, and hanging the tab over it is worse than showing nothing.
    for (let hops = 0; hops < 32 && current.parentId; hops += 1) {
        const parent: Container | undefined =
            containersById.get(current.parentId) ?? (await findContainer(current.parentId));
        if (!parent) {
            stoppedAt.value = current.parentId;
            return "denied";
        }
        if (parent.type !== "document.section" && parent.type !== "document.code") {
            return parent.id;
        }
        current = parent;
    }
    return undefined;
}

/**
 * The container the walk stopped at, kept so that its arrival can be the reason to walk again.
 *
 * A code block's row is the platform's own projection of the document above it (ADR 0011), written
 * after the fence was typed and delivered on the change feed — so the walk can run against a copy
 * that has not been told about it yet. Without this the answer taken in that moment was kept, and the
 * block said the document was not shared until the tab was reloaded. See `SectionView.vue`.
 */
const stoppedAt = ref<string>();
watch(
    () => (stoppedAt.value ? containersById.get(stoppedAt.value) : undefined),
    (arrived) => {
        if (arrived) {
            void open();
        }
    }
);

function close(): void {
    stopUpdates?.();
    stopUpdates = undefined;
    lease.value?.release();
    lease.value = undefined;
}

async function open(): Promise<void> {
    close();
    failure.value = undefined;
    denied.value = false;
    source.value = "";
    try {
        const owner = await findDocument();
        if (owner === "denied") {
            denied.value = true;
            return;
        }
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
}

watch(() => props.containerId, open, { immediate: true });

onBeforeUnmount(close);
</script>

<template>
    <ScrollArea class="note-code-container h-full" data-testid="code-view" :data-mode="mode">
        <!--
            A grant that names this row and nothing above it. The document holds the text, so there
            is nothing here to draw — and the useful thing to say is which of the two the reader
            needs, because "share the document, not the code block" is a sentence they can act on.
        -->
        <div v-if="denied" class="p-4 text-sm text-muted-foreground" data-testid="code-denied">
            <p class="flex items-center gap-2 font-medium text-foreground">
                <Lock class="size-3.5 shrink-0" aria-hidden="true" />
                This is part of a document that is not shared with you
            </p>
            <p class="mt-1">A code block has no text of its own. Ask for the document, and this comes with it.</p>
        </div>
        <p v-else-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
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
                @click="openContainer(documentId, { exact: true })"
            >
                Open the whole document
            </button>
            <MarkdownView class="px-4 py-3" :source="fenced" />
        </template>
    </ScrollArea>
</template>
