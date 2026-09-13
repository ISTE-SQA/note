<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { Lock } from "@lucide/vue";
import { logger } from "@/lib/logger";
import { documents } from "@/lib/document";
import { containersById, findContainer } from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { embedRenderer } from "@/state/plugins";
import { documentSections, type DocumentSection } from "@note/editor-model";
import { documentText } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import type { Container, RenderMode } from "@note/protocol";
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
/** The document above this one is not this reader's to open. Its own state, because it is not a fault. */
const denied = ref(false);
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
    stoppedAt.value = undefined;
    // Typed explicitly: `parent` below is derived from it and it from `parent`, which without an
    // annotation is a circular inference rather than a type.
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
        if (parent.type !== "document.section") {
            return parent.id;
        }
        current = parent;
    }
    return undefined;
}

/**
 * The container the walk stopped at, kept so that its arrival can be the reason to walk again.
 *
 * **A refusal here is an absence, and an absence is not final.** The rows a section is walked out of
 * are the platform's own projection of a document (ADR 0011): the heading is typed, the text syncs,
 * and the row for it is written afterwards and arrives on the change feed. So this walk can run
 * against a copy that has not been told about the section yet — and, before this, said the document
 * was not shared and went on saying it until the tab was reloaded. Walking again costs a lookup in a
 * map, and only ever happens when a container this one was actually waiting for turns up.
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
}

watch(() => props.containerId, open, { immediate: true });

onBeforeUnmount(close);
</script>

<template>
    <ScrollArea class="note-section h-full" data-testid="section-view" :data-mode="mode">
        <!--
            A grant that names this row and nothing above it. The document holds the text, so there
            is nothing here to draw — and the useful thing to say is which of the two the reader
            needs, because "share the document, not the section" is a sentence they can act on.
        -->
        <div v-if="denied" class="p-4 text-sm text-muted-foreground" data-testid="section-denied">
            <p class="flex items-center gap-2 font-medium text-foreground">
                <Lock class="size-3.5 shrink-0" aria-hidden="true" />
                This is part of a document that is not shared with you
            </p>
            <p class="mt-1">A section has no text of its own. Ask for the document, and this comes with it.</p>
        </div>
        <p v-else-if="failure" class="p-4 text-sm text-muted-foreground">{{ failure }}</p>
        <!--
            A section whose path no longer resolves is one whose heading has just been edited: the row
            is a settle behind the text. Saying so beats an empty page, and it corrects itself.
        -->
        <p v-else-if="!slice" class="select-none p-4 text-sm text-muted-foreground">
            This section is no longer in its document.
        </p>
        <template v-else>
            <button
                v-if="mode === 'full' && documentId"
                type="button"
                class="px-4 pt-3 text-xs text-muted-foreground hover:text-foreground hover:underline"
                data-testid="section-open-document"
                @click="openContainer(documentId, { exact: true })"
            >
                Open the whole document
            </button>
            <MarkdownView class="px-4 py-3" :source="text" :embed="embed" />
        </template>
    </ScrollArea>
</template>
