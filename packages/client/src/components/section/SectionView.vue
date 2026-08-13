<script setup lang="ts">
import { ScrollArea } from "@/components/ui/scroll-area";
import { logger } from "@/lib/logger";
import { documents } from "@/lib/document";
import { containersById, ensureContainer } from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { embedRenderer } from "@/state/plugins";
import { documentSections, type DocumentSection } from "@note/editor-model";
import { documentText } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import type { RenderMode } from "@note/protocol";
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";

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

/** The nearest ancestor that is not itself a section — the document the text belongs to. */
const documentId = ref<string>();
const source = ref("");
const failure = ref<string>();
const lease = shallowRef<{ release: () => void }>();
let stopUpdates: (() => void) | undefined;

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

async function findDocument(): Promise<string | undefined> {
    let current = containersById.get(props.containerId) ?? (await ensureContainer(props.containerId));
    // Bounded rather than trusting the data: a cycle here would be a tree the server refuses to
    // write, and hanging the tab over it is worse than showing nothing.
    for (let hops = 0; hops < 32 && current.parentId; hops += 1) {
        const parent = containersById.get(current.parentId) ?? (await ensureContainer(current.parentId));
        if (parent.type !== "document.section") {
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
                failure.value = "This section's document could not be found.";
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
            failure.value = "This section could not be opened.";
            logger.warn("failed to open the document behind a section", props.containerId, error);
        }
    },
    { immediate: true }
);

onBeforeUnmount(close);
</script>

<template>
    <ScrollArea class="note-section h-full" data-testid="section-view" :data-mode="mode">
        <p v-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
        <!--
            A section whose path no longer resolves is one whose heading has just been edited: the row
            is a settle behind the text. Saying so beats an empty page, and it corrects itself.
        -->
        <p v-else-if="!slice" class="p-4 text-sm text-muted-foreground">This section is no longer in its document.</p>
        <template v-else>
            <button
                v-if="mode === 'full' && documentId"
                type="button"
                class="px-4 pt-3 text-xs text-muted-foreground hover:text-foreground hover:underline"
                data-testid="section-open-document"
                @click="openContainer(documentId)"
            >
                Open the whole document
            </button>
            <MarkdownView class="px-4 py-3" :source="text" :embed="embed" />
        </template>
    </ScrollArea>
</template>
