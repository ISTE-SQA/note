<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { containersById } from "@/state/containers";
import { embedRenderer } from "@/state/plugins";
import { documentSections, type DocumentSection } from "@note/editor-model";
import { MarkdownView } from "@note/editor-document/render";
import type { RenderMode } from "@note/protocol";
import { computed } from "vue";
import OpenDocumentButton from "./OpenDocumentButton.vue";
import { followOwningDocument, owningDocumentState } from "./owning-document";
import PartOfDocumentDenied from "./PartOfDocumentDenied.vue";

/**
 * A **section** of a document (ADR 0011): the range of its markdown that runs from one heading to the
 * next heading at that level or above.
 *
 * It is a core view rather than a plugin's because a section is a core type — the platform derives the
 * rows itself in `DocumentProjection`, and a plugin that was uninstalled would otherwise take a third
 * of somebody's tree with it.
 *
 * **It renders, and does not edit.** A section holds no CRDT of its own: the text belongs to the
 * document above it, and two editors bound to overlapping ranges of one `LoroText` would be two
 * cursors fighting over one document. Editing a section means opening the document it is part of,
 * which is the same rule an embedded document already follows, and the heading is a link that does it.
 */
const props = defineProps<{ containerId: string; mode: RenderMode }>();

/** The document the text belongs to — the nearest ancestor that is not itself a section — and its text. */
const owning = owningDocumentState();
const { documentId, source, failure, denied } = owning;

const container = computed(() => containersById.get(props.containerId));

/** The index path the projection recorded, which locates this section in a freshly parsed outline. */
const path = computed<number[]>(() => {
    const config = container.value?.config as { path?: unknown } | null | undefined;
    return Array.isArray(config?.path) ? (config.path as number[]) : [];
});

/**
 * The slice of the document this section names.
 *
 * Recomputed from the source on every change rather than stored, because an offset is invalid the
 * moment anybody types above it. The path is stable across a settle and the offsets are not, which is
 * exactly why the projection stores one and not the other.
 */
const slice = computed(() => {
    if (!source.value || path.value.length === 0) {
        return undefined;
    }
    let sections: DocumentSection[] = documentSections(source.value);
    let found: DocumentSection | undefined;
    for (const index of path.value) {
        found = sections[index];
        if (!found) {
            return undefined;
        }
        sections = found.children;
    }
    return found;
});

const text = computed(() => (slice.value ? source.value.slice(slice.value.from, slice.value.to) : ""));

/** The shell mounts embedded containers; this only says where they go. */
const embed = embedRenderer();

followOwningDocument(owning, {
    containerId: () => props.containerId,
    partOfDocument: (type) => type === "document.section",
    notFound: "This section's document could not be found.",
    notOpened: "This section could not be opened.",
    logMessage: "failed to open the document behind a section"
});
</script>

<template>
    <ScrollArea class="note-section h-full" data-testid="section-view" :data-mode="mode">
        <!--
            A grant that names this row and nothing above it. The document holds the text, so there
            is nothing here to draw — and the useful thing to say is which of the two the reader
            needs, because "share the document, not the section" is a sentence they can act on.
        -->
        <PartOfDocumentDenied v-if="denied" noun="section" data-testid="section-denied" />
        <p v-else-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
        <!--
            A section whose path no longer resolves is one whose heading has just been edited: the row
            is a settle behind the text. Saying so beats an empty page, and it corrects itself.
        -->
        <p v-else-if="!slice" class="select-none p-4 text-sm text-muted-foreground">
            This section is no longer in its document.
        </p>
        <template v-else>
            <OpenDocumentButton
                v-if="mode === 'full' && documentId"
                :document-id="documentId"
                data-testid="section-open-document"
            />
            <MarkdownView class="px-4 py-3" :source="text" :embed="embed" />
        </template>
    </ScrollArea>
</template>
