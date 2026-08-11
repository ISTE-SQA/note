import { HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/**
 * Syntax highlighting for the markup that stays visible — the line under the cursor, and fenced code
 * everywhere.
 *
 * Live preview hides most delimiters, so this is not what makes a heading look like a heading (that
 * is a line decoration and CSS). It is what makes the revealed source readable: the `#` and `**` on
 * the active line are dimmed rather than removed, so the eye keeps its place in the text instead of
 * being drawn to punctuation.
 *
 * Colours come from the shell's design tokens, which are inherited into the plugin's shadow root, so
 * the editor follows the theme without knowing which one is active.
 */
export const markdownHighlight = HighlightStyle.define([
    { tag: tags.processingInstruction, class: "cm-note-markup" },
    { tag: tags.meta, class: "cm-note-markup" },
    { tag: tags.link, class: "cm-note-link" },
    { tag: tags.url, class: "cm-note-url" },
    { tag: tags.monospace, class: "cm-note-code" },
    { tag: tags.keyword, class: "cm-note-keyword" },
    { tag: tags.comment, class: "cm-note-comment" },
    { tag: tags.string, class: "cm-note-string" },
    { tag: tags.number, class: "cm-note-number" },
    { tag: tags.typeName, class: "cm-note-type" },
    { tag: tags.variableName, class: "cm-note-variable" }
]);
