import { HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/**
 * Syntax highlighting, for two different things that happen to share one mechanism.
 *
 * The first is **markdown's own markup** — the `#` and `**` on the line under the cursor. Live
 * preview hides those everywhere else, so this is not what makes a heading look like a heading (that
 * is a line decoration and CSS). It is what keeps the revealed source readable: the punctuation is
 * dimmed rather than coloured, so the eye stays on the prose.
 *
 * The second is **code inside a fence**. `editorSetup` hands `@codemirror/lang-markdown` the full
 * language-data set, so a ```` ```ts ```` block is parsed by the TypeScript grammar and arrives here
 * as ordinary `keyword`/`string`/`comment` tags. Without the rules below those tags exist and are
 * styled by nothing, which is a fenced block rendered in flat grey — the same as no highlighting at
 * all.
 *
 * Classes, not inline colours: the stylesheet is adopted into a plugin's shadow root and the palette
 * has to be overridable there. See `style.css` for the values.
 */
export const markdownHighlight = HighlightStyle.define([
    // --- markdown's own markup ---
    { tag: tags.processingInstruction, class: "cm-note-markup" },
    { tag: tags.meta, class: "cm-note-markup" },
    { tag: tags.link, class: "cm-note-link" },
    { tag: tags.url, class: "cm-note-url" },
    { tag: tags.monospace, class: "cm-note-code" },

    // --- code inside a fence ---
    { tag: tags.comment, class: "cm-note-comment" },
    { tag: [tags.string, tags.special(tags.string), tags.character], class: "cm-note-string" },
    { tag: tags.regexp, class: "cm-note-regexp" },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], class: "cm-note-number" },
    {
        tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.definitionKeyword],
        class: "cm-note-keyword"
    },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.name)], class: "cm-note-type" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], class: "cm-note-function" },
    { tag: [tags.variableName, tags.propertyName, tags.attributeName], class: "cm-note-variable" },
    { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator], class: "cm-note-punctuation" },
    { tag: tags.tagName, class: "cm-note-tag" },
    { tag: tags.invalid, class: "cm-note-invalid" }
]);
