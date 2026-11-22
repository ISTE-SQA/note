<script setup lang="ts">
import { closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldKeymap, indentOnInput, indentUnit } from "@codemirror/language";
import { lintKeymap } from "@codemirror/lint";
import { formatKeymap } from "@codemirror/lsp-client";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState, type Extension } from "@codemirror/state";
import {
    EditorView,
    drawSelection,
    highlightActiveLineGutter,
    highlightSpecialChars,
    keymap,
    lineNumbers,
    rectangularSelection
} from "@codemirror/view";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { loroCollabWith, type LoroCollab } from "@note/editor-document/collab";
import { selectionTheme } from "@note/editor-document";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import type { DocumentHandle } from "@note/plugin-api";
import { onBeforeUnmount, onMounted, useTemplateRef } from "vue";
import type { HylimoLanguageServer } from "../lib/language-server.js";
import { completion } from "../lib/completion.js";
import { bracketTheme } from "../lib/brackets.js";
import { syncScriptFolding } from "../lib/fold.js";
import { selectionLayers } from "../lib/selection.js";
import { tooltipTheme } from "../lib/tooltips.js";
import { sourceText } from "../lib/source.js";
import { syncScript } from "../lib/syncscript.js";

/**
 * The diagram's source: a code editor over the CRDT, with the language server behind it.
 *
 * Not `editorSetup` from `@note/editor-document` — that is the *document* editor, and most of what
 * it adds is prose: live preview, a slash menu, a formatting bar, embeds. This is code, so it gets
 * the things a code editor has and a document does not (line numbers, bracket matching, indentation,
 * an active-line highlight) and none of the things a document has and code does not.
 *
 * What is shared is the part that must be: the CRDT binding. `loroCollab` is the same binding a Note
 * document uses, which is what makes two people editing one diagram behave exactly like two people
 * editing one page — including Ctrl-Z taking back your own last change and not theirs.
 */

const props = defineProps<{
    server: HylimoLanguageServer;
    handle: DocumentHandle;
    /** This editor's document URI on the language server. Unique per mounted view. */
    uri: string;
    editable: boolean;
}>();

const emit = defineEmits<{
    ready: [view: EditorView];
    /**
     * Whether the document has anything in it, reported from the *editor* rather than from the CRDT.
     *
     * Both a local edit and a remote one arrive as a CodeMirror transaction — `loroCollab` dispatches
     * the remote ones into the view — so this is the one place that sees every change. Watching the
     * Loro document instead would miss the case that matters most: the person who just clicked a
     * starter, whose own edit is local and fires no remote update.
     */
    empty: [value: boolean];
}>();

const host = useTemplateRef<HTMLDivElement>("host");
let view: EditorView | undefined;
/**
 * The CRDT binding, kept because the canvas needs its two commands.
 *
 * Ctrl-Z pressed with the *picture* focused does not reach this editor: sprotty sends the language
 * server a `remoteUndo`, which comes back as a call on the diagram's server proxy. What has to
 * happen then is this editor's undo — there is only one document and only one undo stack — so the
 * commands are handed up through {@link defineExpose}.
 */
let collab: LoroCollab | undefined;

/**
 * Every local change, pushed to the server at once.
 *
 * `serverDiagnostics` already schedules a sync half a second after a change, which is right for
 * diagnostics and wrong for everything else here. The server holds its own copy of the text and
 * computes **graphical edits against it**: drag a box a moment after typing, and a debounced client
 * hands the server a document it has not seen the last keystroke of, so the edit it sends back names
 * offsets that have moved. Syncing on every change is also what HyLiMo's own editors do — the
 * picture is meant to follow the text as it is typed, which is the whole of "live" in live modelling.
 */
function syncEagerly(): Extension {
    return EditorView.updateListener.of((update) => {
        if (update.docChanged) {
            props.server.client.sync();
            emit("empty", update.state.doc.toString().trim().length === 0);
        }
    });
}

/**
 * The CRDT binding, installed whether or not this person may write.
 *
 * It is two halves and only one of them is about writing. The sync half is what makes a *reader* see
 * the diagram change while somebody else edits it — the same live document everybody else in this
 * product gets — and leaving it out for a viewer would freeze the source at whatever it said when
 * the tab opened while the picture beside it went on redrawing. Nothing local can reach it either
 * way: the editor is read-only, and a canvas somebody may not write is locked (`lib/canvas.ts`), so
 * there are no local operations for the undo half to have an opinion about.
 */
function editing(): Extension {
    collab = loroCollabWith(props.handle.doc, sourceText);
    return collab.extension;
}

/**
 * The code-editor half of the editor's extensions, in the order they are installed: gutters, the
 * selection, brackets, indentation, folding, the language, completion and tooltips. None of it reads
 * this editor's props.
 */
function codeEditorBasics(): Extension[] {
    return [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        drawSelection(),
        /**
         * The selection, in the colour every other editor in this product draws it.
         *
         * It has to be a *theme* and cannot be a rule in `style.css`: `drawSelection` paints its
         * rectangles from CodeMirror's base theme — a lilac chosen against CodeMirror's own light
         * theme — through a selector four classes deep, and a shadow root orders its adopted
         * sheets before the base theme's `<style>`. Shared with the document editor rather than
         * restated, because which colour a selection is is a decision about the product.
         */
        selectionTheme,
        /**
         * The selection drawn as tall as the line it is on, the current line highlighted only
         * while there is not one, and the other occurrences of the selected word (`lib/selection.ts`).
         * CodeMirror's own rectangles are the height of the *text*, which beside a full-height
         * current-line band reads as two different ideas of what a line is.
         */
        selectionLayers(),
        rectangularSelection(),
        highlightSelectionMatches(),
        bracketMatching(),
        /**
         * And the pair of them drawn in this product's colours and at this line's height
         * (`lib/brackets.ts`) — the base theme's is a hard-coded teal on a text-tall box.
         */
        bracketTheme,
        closeBrackets(),
        indentOnInput(),
        indentUnit.of("    "),
        /**
         * The vertical rules down each level of indentation, which is what makes a nested
         * `layout { }` inside a `class { }` inside a `classDiagram { }` readable at a glance.
         * CodeMirror has no such thing of its own; this is the CM6 package that does it.
         */
        indentationMarkers({
            hideFirstIndent: true,
            highlightActiveBlock: true,
            thickness: 1,
            // The same token in both, because the package picks between them on CodeMirror's own
            // dark-theme flag and this editor has none: the shell's theme is a custom property
            // that has already crossed into the shadow root by the time this is painted.
            colors: {
                light: "var(--border)",
                dark: "var(--border)",
                activeLight: "var(--muted-foreground)",
                activeDark: "var(--muted-foreground)"
            }
        }),
        /**
         * Folding, by braces (`lib/fold.ts`) — the state, the gutter and the ranges together.
         *
         * A `StreamLanguage` has no syntax tree for `foldNodeProp` to hang on, so the range comes
         * from reading the text — which for a language whose only block is `{ }` is both cheap
         * and exact.
         */
        syncScriptFolding(),
        /*
         * No `lineWrapping`, and that is the decision rather than the omission.
         *
         * This is a program. A wrapped line of prose is still one thought, but a wrapped line of
         * SyncScript loses the one thing its indentation was carrying — which level of `{ }` it
         * is inside — and the guides down each level (above) then point at a line that starts
         * halfway across the pane. Every code editor anybody reaches for scrolls instead, and the
         * pane is narrow here by design: it is half of a split with a picture in the other half.
         */
        syncScript(),
        completion(),
        /**
         * Every tooltip's card, and the diagnostic drawn on one (`lib/tooltips.ts`). The base
         * theme's is `#f5f5f5` under CodeMirror's *own* light/dark flag, which this editor does
         * not set — so a diagnostic on a dark diagram was white text on a white card.
         */
        tooltipTheme
    ];
}

onMounted(() => {
    const state = EditorState.create({
        doc: sourceText(props.handle.doc).toString(),
        extensions: [
            ...codeEditorBasics(),
            // `plugin` is what opens the document on the server: it sends `textDocument/didOpen` and
            // carries the completion source, the diagnostics and the formatting command with it.
            props.server.client.plugin(props.uri, "syncscript"),
            syncEagerly(),
            /**
             * CodeMirror's own history is off, and `loroCollab` supplies its own Ctrl-Z. The CRDT's
             * undo stack knows whose operation each entry was; a linear one would take back a
             * colleague's paragraph because it happened last.
             */
            editing(),
            keymap.of([
                ...closeBracketsKeymap,
                ...defaultKeymap,
                ...searchKeymap,
                ...completionKeymap,
                ...foldKeymap,
                ...lintKeymap,
                ...formatKeymap,
                indentWithTab
            ]),
            EditorState.readOnly.of(!props.editable),
            EditorView.editable.of(props.editable)
        ]
    });
    view = new EditorView({ state, parent: host.value! });
    emit("ready", view);
    emit("empty", state.doc.toString().trim().length === 0);
});

defineExpose({
    focus(): void {
        view?.focus();
    },
    /**
     * A pane that was hidden and is now shown has to be measured again.
     *
     * The source pane is mounted even when it is not on screen — the language server's idea of an
     * open document is this editor, so a collapsed pane still holds one — and CodeMirror measures
     * zero for everything while its container has no box. Without this, revealing it draws one line
     * of text in the top left corner until something else happens to make it re-measure.
     */
    remeasure(): void {
        view?.requestMeasure();
    },
    undo(): boolean {
        return view !== undefined && collab !== undefined ? collab.undo(view) : false;
    },
    redo(): boolean {
        return view !== undefined && collab !== undefined ? collab.redo(view) : false;
    }
});

onBeforeUnmount(() => {
    view?.destroy();
    view = undefined;
});
</script>

<template>
    <!--
        One scroller, and it is the product's own (CLAUDE.md §3) — in **both** directions. The editor
        is mounted content-sized with its own scroller turned off (`.hylimo-source` in `style.css`),
        so what scrolls is this `ScrollArea`: CodeMirror measures its viewport against the nearest
        scrolling ancestor, keeps virtualising, and keeps the caret in view sideways as well as down.
        The line numbers stay put because they are `position: sticky` against that same scroller.
    -->
    <ScrollArea class="scroll-area-fill h-full min-h-0">
        <!--
            The `flex-1` child `.scroll-area-fill` asks for (`@note/ui/base.css`): reka's own wrapper
            shrink-wraps, so without one the editor is as tall as its text and the empty space under
            the last line belongs to nothing — click it and the caret does not move.
        -->
        <div class="flex min-h-0 flex-1 flex-col">
            <div ref="host" class="hylimo-source" />
        </div>
        <ScrollBar orientation="horizontal" />
    </ScrollArea>
</template>
