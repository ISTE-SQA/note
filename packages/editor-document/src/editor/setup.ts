import { trackFocus } from "./active.js";
import { clipboard } from "./clipboard.js";
import { contextMenu } from "./context-menu.js";
import { dropCaret } from "./drop-caret.js";
import { codeHover } from "./code-hover.js";
import { embedNavigation } from "./embed-nav.js";
import { embedResize } from "./embed-resize.js";
import { embedSelection } from "./embed-select.js";
import { formatBar } from "./format-bar.js";
import { linkBar } from "./link-bar.js";
import { listHang } from "./list-hang.js";
import { livePreview } from "./live-preview.js";
import { marginClick } from "./margin-click.js";
import { scrollAnchor } from "./scroll-anchor.js";
import { ruleNavigation } from "./rule-nav.js";
import { defaultSlashCommands, slashCommands, type SlashCommand } from "./slash.js";
import { keyboardTools } from "./keyboard-tools.js";
import type { EmbedRenderer } from "./widgets.js";
import { closeBrackets } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import {
    Decoration,
    EditorView,
    drawSelection,
    highlightSpecialChars,
    keymap,
    rectangularSelection
} from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { markdownHighlight } from "./highlight.js";
import { taskDrag } from "./task-drag.js";
import { textDrag } from "./text-drag.js";
import { toggleTask } from "./tasks.js";
import { outboundConfig, type OutboundConfig } from "./outbound-facet.js";
import { placeholderHeld } from "./placeholder-hold.js";

/**
 * The extension set that makes a CodeMirror view a Note document editor.
 *
 * Assembled by hand rather than from `basicSetup`, because most of what `basicSetup` provides — line
 * numbers, a fold gutter, bracket matching, a lint gutter — belongs to a code editor and would be
 * noise in prose. What is kept is the part every text field needs and nobody should reimplement:
 * history, a drawn selection that can span widgets, IME-safe input handling, and the default keymap.
 *
 * Collaboration is deliberately *not* here. The CRDT binding (`crdt.ts`) is passed in by the caller,
 * because a mail draft or a chat composer uses this editor with no CRDT behind it at all.
 */
export interface EditorSetupOptions {
    readonly?: boolean;
    placeholder?: string;
    /**
     * CodeMirror's own undo history. Off when a CRDT is behind the editor: Loro's undo manager is the
     * one that knows not to revert another peer's edits, and two histories fighting over the same keys
     * would make Ctrl-Z mean whichever one ran first.
     */
    nativeHistory?: boolean;
    /** Mounts an embedded container; supplied by the shell. */
    embed?: EmbedRenderer;
    /** Appended to {@link defaultSlashCommands}. Host commands — "Embed a container", "Upload". */
    commands?: SlashCommand[];
    /**
     * **This editor is a composer** — what is written here is going out of the product, and each embed
     * in it will be exported on the way (§7.6). Set by the mail and chat composers; absent everywhere
     * else, which is what keeps "send this one as…" off the ⋯ menu of a page that is not going
     * anywhere.
     */
    outbound?: OutboundConfig;
    /** The CRDT binding, the presence plugin, or anything else the host wants to layer on. */
    extra?: Extension[];
}

/**
 * The selection, which is the one colour in this editor that a stylesheet cannot set.
 *
 * `drawSelection` paints rectangles and colours them from CodeMirror's *base theme* — a lilac chosen
 * against its own light theme, illegible over this editor's text — with a selector four classes deep
 * (`&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground`). A rule in `style.css`
 * would have to beat that from a stylesheet the shadow root orders *first*, which means outrunning a
 * generated class name by hand. A theme is mounted after every base theme by construction, so it
 * wins by position; the same reason the slash menu is a theme (see `slash.ts`).
 *
 * The colour is the shell's `--accent`: the tone a selected sidebar row and the active tab already
 * wear. A selection in a document says the same thing they do, and its text stays legible because
 * that pair of tokens is designed to be read together.
 *
 * Exported because it is a decision about **the product**, not about this editor: the diagram
 * plugin's code editor is a different setup entirely and a selection that differed there would be
 * the same act of selecting text drawn in two colours in one window.
 */
export const selectionTheme = EditorView.theme({
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
        background: "var(--accent, #d4d4d8)"
    },
    // Unfocused: a memory of a selection rather than one.
    "& > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
        background: "var(--muted, #ececef)"
    },
    "& .cm-content ::selection": {
        background: "var(--accent, #d4d4d8)"
    }
});

/**
 * The placeholder in the product's muted tone, rather than CodeMirror's `#888`.
 *
 * A theme for the same reason as {@link selectionTheme}: the base theme's rule is a `<style>` in the
 * editor's root and beats anything in an adopted sheet. `#888` is mid-grey in both themes, so it was
 * a shade off every other hint in light mode and too bright in dark — and the chat composer, which
 * draws a stand-in for this box until somebody engages, drew its hint in `--muted-foreground` and
 * visibly changed colour on the click that swapped one for the other.
 */
export const placeholderTheme = EditorView.theme({
    ".cm-placeholder-line": {
        position: "relative"
    },
    // Over the line rather than in it: `left`/`right` 0 with the line's own padding puts the text
    // exactly where typing would, and wrapping where a typed line would wrap.
    ".cm-placeholder-line::before": {
        content: "attr(data-placeholder)",
        position: "absolute",
        top: "0",
        left: "0",
        right: "0",
        padding: "inherit",
        color: "var(--muted-foreground, #888)",
        pointerEvents: "none"
    }
});

/**
 * **The hint in an empty editor, drawn by the empty line itself** rather than as a widget in it.
 *
 * CodeMirror's own `placeholder` is an inline, non-editable `<span>` of text at position 0, in front
 * of the line's `<br>`. The browser's caret has nowhere to be in that line *but* after the span, so on
 * Android the system's caret and its teardrop handle sat at the end of "Write something, …" while the
 * caret CodeMirror draws was at the start. A line decoration adds nothing to the line's content — an
 * absolutely placed `::before` is out of the flow — so the one place for a caret is where the text
 * will go. `aria-placeholder` is what CodeMirror's version gave screen readers, and is kept.
 */
export function placeholderLine(text: string): Extension {
    const shown = Decoration.set([
        Decoration.line({ class: "cm-placeholder-line", attributes: { "data-placeholder": text } }).range(0)
    ]);
    return [
        // Not under a paste still uploading into the empty page, either (`placeholderHeld`).
        EditorView.decorations.of((view) =>
            view.state.doc.length > 0 || view.state.facet(placeholderHeld) ? Decoration.none : shown
        ),
        EditorView.contentAttributes.of({ "aria-placeholder": text }),
        placeholderTheme
    ];
}

/** What every Note editor has, read-only or not, in the order it takes precedence. */
function baseExtensions(options: EditorSetupOptions): Extension[] {
    return [
        trackFocus(),
        drawSelection(),
        selectionTheme,
        dropCaret(),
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
        listHang(),
        linkBar(),
        embedSelection(),
        embedResize(),
        embedNavigation(),
        marginClick(),
        scrollAnchor(),
        ruleNavigation(),
        clipboard(),
        contextMenu(),
        codeHover(),
        toggleTask(),
        taskDrag(),
        textDrag(),
        closeBrackets(),
        keymap.of([...defaultKeymap, indentWithTab])
    ];
}

/**
 * The extensions that make a view a Note editor, without collaboration: the caller adds a CRDT binding
 * through `options.extra` and turns `nativeHistory` off when it does. See the module comment.
 */
export function editorSetup(options: EditorSetupOptions = {}): Extension[] {
    const nativeHistory = options.nativeHistory ?? true;
    const extensions = baseExtensions(options);

    if (options.outbound) {
        extensions.push(outboundConfig.of(options.outbound));
    }

    if (nativeHistory) {
        extensions.push(history(), keymap.of(historyKeymap));
    }

    if (!options.readonly) {
        const commands = [...defaultSlashCommands, ...(options.commands ?? [])];
        extensions.push(slashCommands(commands), formatBar(), keyboardTools(commands));
    }
    if (options.placeholder) {
        extensions.push(placeholderLine(options.placeholder));
    }
    if (options.readonly) {
        extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    }
    if (options.extra) {
        extensions.push(...options.extra);
    }
    return extensions;
}
