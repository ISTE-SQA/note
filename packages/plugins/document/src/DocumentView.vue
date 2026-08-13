<script setup lang="ts">
import { blockSource, containerDrop, embedCommands, tableImport } from "./embeds";
import { MarkdownView, NoteEditor, documentText } from "@note/editor-document";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { onBeforeUnmount, ref, shallowRef, watchEffect } from "vue";

/**
 * A document, in all three render modes.
 *
 * `full` is the editor; `embed` and `sidebar` are the rendered projection, because an embedded
 * document is something you read inside another container and giving it an editor would mean two
 * editors fighting over one keyboard. Editing an embed means opening it.
 *
 * Everything reactive here hangs off one `DocumentHandle`: the shell owns the CRDT document, the
 * subscription and the presence channel, and hands them over already synchronised.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const handle = shallowRef<DocumentHandle>();
const source = ref("");
const failure = ref<string>();
let release: (() => void) | undefined;

const editable = props.ctx.mode === "full" && props.ctx.permission.value !== "view";

/** The shell mounts embedded containers; this plugin only says where they go. */
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, options);

watchEffect(async () => {
    try {
        const opened = await props.ctx.document(props.ctx.containerId);
        await opened.ready;
        handle.value = opened;

        // The rendered modes need the text; the editor does not, because CodeMirror is bound to the
        // CRDT directly and re-reading it here would be a second source of truth.
        if (props.ctx.mode !== "full") {
            const text = documentText(opened.doc);
            source.value = text.toString();
            release = opened.onRemoteUpdate(() => {
                source.value = text.toString();
            });
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "This document could not be opened.";
        props.ctx.log.error("failed to open document", { containerId: props.ctx.containerId });
    }
});

onBeforeUnmount(() => release?.());
</script>

<template>
    <div
        class="note-document"
        :class="{ 'note-document-editing': editable }"
        :data-mode="ctx.mode"
        data-testid="document-view"
    >
        <p v-if="failure" class="note-document-error">{{ failure }}</p>
        <template v-else-if="handle">
            <NoteEditor
                v-if="editable"
                :doc="handle.doc"
                :presence="handle.presence"
                :user="{ id: ctx.platform.user.id, name: ctx.platform.user.displayName }"
                :embed="embed"
                :commands="embedCommands(ctx)"
                :extensions="[containerDrop(ctx), blockSource(ctx), tableImport(ctx)]"
                placeholder="Write something, or press / for commands"
            />
            <MarkdownView v-else :source="source" :embed="embed" />
        </template>
        <p v-else class="note-document-loading">Loading…</p>
    </div>
</template>
