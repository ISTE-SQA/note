<script setup lang="ts">
import { blockSource, containerDrop, embedCommands, tableImport } from "../lib/embeds";
import { registerEditor } from "../lib/editors";
import { MarkdownView, NoteEditor, OutlineFrame, documentText } from "@note/editor-document";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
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

/**
 * Where this document can be typed in.
 *
 * **`embed` as well as `full`** (ADR 0083). A document embedded in a page used to be a rendering you
 * had to open before you could change a word, and the rule was there for a real reason: two editors
 * bound to one `LoroText` is the thing the old comment warned about. It turns out not to be a
 * problem, and the reason is the same one that makes two *people* work — the binding treats anything
 * it did not dispatch as remote, and `ctx.document` hands both instances the same reference-counted
 * handle, so the second editor is exactly as remote as a colleague in another browser.
 *
 * `sidebar` and the export stay read-only, and not for want of trying: a sidebar entry is a preview
 * two lines tall, and an export is a snapshot by definition.
 */
const editable = (props.ctx.mode === "full" || props.ctx.mode === "embed") && props.ctx.permission.value !== "view";

/**
 * Whether this rendering owns a viewport, or is a box inside somebody else's.
 *
 * A tab is the first; an embed and a sidebar entry are the second — they are sized by their host and
 * must never claim a viewport's height or scroll inside one, because the container they are drawn in
 * is already scrolling.
 */
const paned = props.ctx.mode !== "embed" && props.ctx.mode !== "sidebar";

/**
 * The pane's own box, which is entirely about *height and horizontal room* — everything that styles
 * markdown itself belongs to `@note/editor-document`, so that a document quoted in a mail looks like
 * one in its own tab.
 *
 * **The horizontal padding is inside the scroller, never on it.** Padding on the scrolling element
 * pushes its bar inwards, and the result reads backwards: a strip of empty pane to the right of the
 * bar, and the text ending flush against the bar's left edge as though the bar belonged to the
 * content. The inset the prose needs comes from `editor-document`'s own
 * `max-width: min(--note-measure, 100% - 3rem)` with `margin-inline: auto`; the rendered view, which
 * has no such measure of its own, gets it here on the content rather than on the frame.
 *
 * It must not be re-added as padding on `.cm-content` either — that is a place CodeMirror cannot
 * see. `rectanglesForRange` builds a selection's full-width band from `contentRect.left` plus **the
 * `.cm-line`'s** padding, which this editor resets to zero, so every selection spanning more than one
 * line was drawn 1.5rem to the left of the text it was selecting.
 */
const box = paned ? "h-full" : "h-auto px-4 py-3";

/**
 * What the editor is told about the space it is in.
 *
 * `note-outer-scroll` either way — the editor never draws its own scrollbar (CLAUDE.md §3). What
 * changes is whether there is a viewport for it to be scrolled *within*: in a pane there is, and it
 * keeps `40vh` under the last line so the end of a long document can be brought to the middle of the
 * screen. Embedded there is none, and that reservation is drawn as empty card instead.
 */
const hostClass = paned ? "note-outer-scroll" : "note-outer-scroll note-in-flow";

/**
 * The shell mounts embedded containers; this plugin only says where they go.
 *
 * A `reference` included, which for one day it drew itself as a plain link (ADR 0159, reversed by
 * ADR 0176). The badge is the shell's to draw — its icon from the type registry, its title from the
 * container row, its click from the one door — and a page drawing its own was a second kind of
 * reference in a product that has one.
 */
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, options);

watchEffect(async () => {
    try {
        const opened = await props.ctx.document(props.ctx.containerId);
        await opened.ready;
        handle.value = opened;

        /*
         * **Whatever is not the editor needs the text**, and that is not the same set as "not a tab".
         *
         * The editor does not: CodeMirror is bound to the CRDT directly, and re-reading it here would
         * be a second source of truth. Everything else is `MarkdownView`, which is handed a string.
         *
         * This asked about the *mode* and the template asks about {@link editable}, and the two
         * stopped agreeing the moment `view` was a permission somebody could actually be given: a
         * document shared read-only is `full` mode and **not** editable, so the template drew the
         * markdown view and this never filled it. The tab opened completely blank — no editor, no
         * text, no message — which is the worst possible answer to "somebody shared a page with me".
         * One flag, asked once, is the fix and the guard against it happening again.
         */
        if (!editable) {
            const text = documentText(opened.doc);
            source.value = text.toString();
            release = opened.onRemoteUpdate(() => {
                source.value = text.toString();
            });
        } else if (paned) {
            // The outline beside the editor reads the headings off the text, local keystrokes
            // included — which `onRemoteUpdate` is not.
            const text = documentText(opened.doc);
            source.value = text.toString();
            release = opened.doc.subscribe(() => {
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
const editor = useTemplateRef<{
    select(from: number, to: number): boolean;
    topAt(position: number): number | undefined;
}>("editor");

/** Where a heading is, for the outline: the editor's own answer, since most of its lines are not drawn. */
const locate = editable ? (section: { from: number }) => editor.value?.topAt(section.from) : undefined;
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
            <!--
                One scroller for a document, and it is the same one the rest of the product uses
                (CLAUDE.md §3). CodeMirror is mounted with `note-outer-scroll`, which makes it as tall
                as its text and leaves the scrolling here — see `editor-document/src/style.css` for
                what that does and does not cost. `scroll-area-fill` is what makes the space under the
                last line still part of the editor.

                Horizontally as well, because a document can hold a table that will not shrink; it is
                a bar nobody should ever see, and a document whose table is drawn off the edge of the
                pane with no way to reach it is the alternative.
            -->
            <!-- The outline only in a tab: a `reference` card is too small to hold one. -->
            <OutlineFrame v-if="paned" :source="ctx.mode === 'full' ? source : ''" :locate="locate">
                <ScrollArea class="scroll-area-fill min-h-0 flex-1">
                    <div class="flex min-h-0 flex-1 flex-col" :class="editable ? undefined : 'px-6'">
                        <NoteEditor
                            v-if="editable"
                            ref="editor"
                            :class="hostClass"
                            :doc="handle.doc"
                            :presence="handle.presence"
                            :embed="embed"
                            :commands="embedCommands(ctx)"
                            :extensions="[containerDrop(ctx), blockSource(ctx), tableImport(ctx)]"
                            placeholder="Write something, or press / for commands"
                        />
                        <MarkdownView v-else :source="source" :embed="embed" />
                    </div>
                    <ScrollBar orientation="horizontal" />
                </ScrollArea>
            </OutlineFrame>
            <!--
                Embedded, and editable: the same editor without a scroller of its own, because the
                page around it is already scrolling and a box that scrolls inside a scrolling page is
                the thing `paned` exists to avoid.
            -->
            <NoteEditor
                v-else-if="editable"
                ref="editor"
                :class="hostClass"
                :doc="handle.doc"
                :presence="handle.presence"
                :embed="embed"
                :commands="embedCommands(ctx)"
                :extensions="[containerDrop(ctx), blockSource(ctx), tableImport(ctx)]"
                placeholder="Write something, or press / for commands"
            />
            <MarkdownView v-else :source="source" :embed="embed" />
        </template>
        <p v-else class="py-4 text-[0.9rem] text-muted-foreground select-none">Loading…</p>
    </div>
</template>
