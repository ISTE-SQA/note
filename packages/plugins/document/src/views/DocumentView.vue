<script setup lang="ts">
import { blockSource, containerDrop, embedCommands, tableImport } from "../lib/embeds";
import { registerEditor } from "../lib/editors";
import { MarkdownView, NoteEditor, documentText } from "@note/editor-document";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { onBeforeUnmount, ref, shallowRef, useTemplateRef, watch, watchEffect } from "vue";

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

/**
 * The pane's own box, which is entirely about *height and horizontal room* — everything that styles
 * markdown itself belongs to `@note/editor-document`, so that a document quoted in a mail looks like
 * one in its own tab.
 *
 * Three cases, and the branch is here rather than in the class list because they contradict each
 * other: two padding utilities on one element are settled by the order Tailwind emits them in, not by
 * the order they are written in, which is not a thing to leave to chance.
 *
 * **While the editor is mounted the pane keeps no horizontal padding at all.** CodeMirror scrolls
 * itself — `.cm-scroller` is the element it virtualises the viewport against — so padding on the pane
 * pushes the whole scroller inwards and the scrollbar with it. The result reads backwards: a strip of
 * empty pane to the right of the bar, and the text ending flush against the bar's left edge, as
 * though the bar belonged to the content. The inset the prose still needs comes from
 * `editor-document`'s own `max-width: min(--note-measure, 100% - 3rem)` with `margin-inline: auto`.
 * It used to be re-added as padding on `.cm-content`, which is a place CodeMirror cannot see:
 * `rectanglesForRange` builds the selection's full-width band from `contentRect.left` plus **the
 * `.cm-line`'s** padding, which this editor resets to zero — so every selection spanning more than
 * one line was drawn 1.5rem to the left of the text it was selecting. Horizontal room for prose
 * belongs to the box's width in this editor, never to its padding.
 *
 * Embedded and sidebar renderings are sized by their host and must not claim a viewport's height.
 */
const box =
    props.ctx.mode === "embed" || props.ctx.mode === "sidebar"
        ? "h-auto px-4 py-3"
        : editable
          ? "h-full"
          : "h-full px-6";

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

/**
 * The editor, published for `reveal` (ADR 0059) and for nothing else.
 *
 * Only in `full`: the other two modes render markdown and have no editor to scroll, so a search hit
 * on an embedded document falls through to opening it, which is what a reader wants anyway.
 */
const editor = useTemplateRef<{ select(from: number, to: number): boolean }>("editor");
let unregister: (() => void) | undefined;

watch(editor, (instance) => {
    unregister?.();
    unregister = instance ? registerEditor(props.ctx, { select: (from, to) => instance.select(from, to) }) : undefined;
});

onBeforeUnmount(() => {
    release?.();
    unregister?.();
});
</script>

<template>
    <div class="flex min-h-0 flex-col" :class="box" :data-mode="ctx.mode" data-testid="document-view">
        <p v-if="failure" class="py-4 text-[0.9rem] text-muted-foreground">{{ failure }}</p>
        <template v-else-if="handle">
            <NoteEditor
                v-if="editable"
                ref="editor"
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
        <p v-else class="py-4 text-[0.9rem] text-muted-foreground">Loading…</p>
    </div>
</template>
