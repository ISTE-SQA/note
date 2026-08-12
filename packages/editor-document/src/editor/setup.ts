import { trackFocus } from "./active.js";
import { clipboard } from "./clipboard.js";
import { codeHover } from "./code-hover.js";
import { livePreview } from "./live-preview.js";
import { defaultSlashCommands, slashCommands, type SlashCommand } from "./slash.js";
import type { EmbedRenderer } from "./widgets.js";
import { closeBrackets } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import {
    EditorView,
    drawSelection,
    dropCursor,
    highlightSpecialChars,
    keymap,
    placeholder as placeholderExtension,
    rectangularSelection
} from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { markdownHighlight } from "./highlight.js";
import { taskDrag } from "./task-drag.js";
import { toggleTask } from "./tasks.js";

/**
 * The extension set that makes a CodeMirror view a Note document editor.
 *
 * Assembled by hand rather than from `basicSetup`, because most of what `basicSetup` provides — line
 * numbers, a fold gutter, bracket matching, a lint gutter — belongs to a code editor and would be
 * noise in prose. What is kept is the part every text field needs and nobody should reimplement:
 * history, a drawn selection that can span widgets, IME-safe input handling, and the default keymap.
 *
 * Collaboration is deliberately *not* here. `loro-codemirror`'s plugins are passed in by the caller,
 * because a mail draft or a chat composer uses this editor with no CRDT behind it at all.
 */
export interface EditorSetupOptions {
    readonly?: boolean;
    placeholder?: string;
    /**
     * CodeMirror's own undo history. Off when a CRDT is behind the editor: `loro-codemirror`'s undo
     * manager is the one that knows not to revert another peer's edits, and two histories fighting
     * over the same keys would make Ctrl-Z mean whichever one ran first.
     */
    nativeHistory?: boolean;
    /** Mounts an embedded container; supplied by the shell. */
    embed?: EmbedRenderer;
    /** Appended to {@link defaultSlashCommands}. Host commands — "Embed a container", "Upload". */
    commands?: SlashCommand[];
    /** `loro-codemirror` plugins, or anything else the host wants to layer on. */
    extra?: Extension[];
}

export function editorSetup(options: EditorSetupOptions = {}): Extension[] {
    const nativeHistory = options.nativeHistory ?? true;
    const extensions: Extension[] = [
        trackFocus(),
        drawSelection(),
        dropCursor(),
        rectangularSelection(),
        highlightSpecialChars(),
        EditorView.lineWrapping,
        // `codeLanguages` is what makes a fenced block more than grey text: without it lezer leaves
        // the fence's body as one `CodeText` token and there is nothing for the highlighter to
        // colour. `languages` loads each grammar with a dynamic import the first time a block claims
        // it, so a document with no code costs nothing.
        markdown({ extensions: noteMarkdownExtensions, codeLanguages: languages }),
        syntaxHighlighting(markdownHighlight),
        livePreview(options.embed ? { embed: options.embed } : {}),
        clipboard(),
        codeHover(),
        toggleTask(),
        taskDrag(),
        closeBrackets(),
        keymap.of([...defaultKeymap, indentWithTab])
    ];

    if (nativeHistory) {
        extensions.push(history(), keymap.of(historyKeymap));
    }

    if (!options.readonly) {
        extensions.push(slashCommands([...defaultSlashCommands, ...(options.commands ?? [])]));
    }
    if (options.placeholder) {
        extensions.push(placeholderExtension(options.placeholder));
    }
    if (options.readonly) {
        extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    }
    if (options.extra) {
        extensions.push(...options.extra);
    }
    return extensions;
}
