import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { monarchTokenProvider } from "@hylimo/monaco-editor-support";
import { monarchLanguage, type MonarchGrammar } from "./monarch.js";
import type { Extension } from "@codemirror/state";

/**
 * SyncScript for CodeMirror: HyLiMo's grammar, HyLiMo's token names, this product's palette.
 *
 * The grammar itself is not here — it is `monarchTokenProvider`, published by HyLiMo, interpreted by
 * `monarch.ts`. What this file owns is the two ends of it: which CodeMirror highlighting tag each of
 * the grammar's token names means, and what those tags look like.
 */

/**
 * The grammar, as data.
 *
 * `@hylimo/monaco-editor-support` types this as Monaco's `IMonarchLanguage` and imports those types
 * from `monaco-editor`, which this plugin deliberately does not install — the module itself is a
 * plain object with no Monaco in it at runtime, which is exactly why it can be reused here. The cast
 * is to *our* description of the subset the engine implements, so the shape this file depends on is
 * written down in a file we own rather than inferred from a package that is not installed.
 */
const grammar = monarchTokenProvider as unknown as MonarchGrammar;

/**
 * HyLiMo's token names, as CodeMirror highlighting tags.
 *
 * The names are TextMate-flavoured and hierarchical (`string.escape.invalid`), so the mapping is by
 * longest prefix: an upstream grammar that grows a `string.something` tomorrow is highlighted as a
 * string today rather than as nothing. `white` maps to nothing, which is what it means.
 *
 * The one that looks odd is `default`. In this grammar it is not "ordinary text" — SyncScript's
 * rules cover everything that is legal, so the default token is only ever emitted for a character
 * that could not be tokenized at all. Monaco's own theme paints it bright red for that reason, and
 * `invalid` is CodeMirror's word for the same thing.
 */
const tokenNames: [prefix: string, name: string][] = [
    ["entity.name.function", "variableName.function"],
    ["variable.property", "propertyName"],
    ["variable", "variableName"],
    ["constant.numerical", "number"],
    ["string.escape.invalid", "invalid"],
    ["string.escape", "escape"],
    ["string", "string"],
    ["comment", "comment"],
    ["operator", "operator"],
    ["delimiter.curly", "brace"],
    ["delimiter.round", "paren"],
    ["delimiter.square", "squareBracket"],
    ["delimiter", "separator"],
    ["white", ""],
    ["default", "invalid"]
];

function tagFor(token: string): string | null {
    for (const [prefix, name] of tokenNames) {
        if (token === prefix || token.startsWith(`${prefix}.`)) {
            return name.length > 0 ? name : null;
        }
    }
    return null;
}

export const syncScriptLanguage = StreamLanguage.define(monarchLanguage(grammar, tagFor));

/**
 * The palette, as classes rather than colours.
 *
 * The values are the shell's `--cm-note-*` tokens — the ones a fenced code block in a document is
 * painted with — so a diagram's source and a snippet in the page next to it are the same colours in
 * both themes. Custom properties cross a shadow boundary, so reading them here is all it takes; the
 * classes are declared in this plugin's `style.css` because that is the sheet adopted into the root
 * these editors are mounted in.
 *
 * SyncScript has no keywords, so `cm-note-keyword` has no counterpart on purpose. What carries the
 * structure instead is the function/property/variable distinction the grammar works out from
 * position, which is why those three are the three that differ most.
 */
const highlight = HighlightStyle.define([
    { tag: tags.function(tags.variableName), class: "cm-hyl-function" },
    { tag: tags.propertyName, class: "cm-hyl-property" },
    { tag: tags.variableName, class: "cm-hyl-variable" },
    { tag: tags.number, class: "cm-hyl-number" },
    { tag: tags.string, class: "cm-hyl-string" },
    { tag: tags.escape, class: "cm-hyl-escape" },
    { tag: tags.comment, class: "cm-hyl-comment" },
    { tag: tags.operator, class: "cm-hyl-operator" },
    { tag: [tags.brace, tags.paren, tags.squareBracket, tags.separator], class: "cm-hyl-punctuation" },
    { tag: tags.invalid, class: "cm-hyl-invalid" }
]);

/** The language and its highlighting, for an editor and for a read-only view alike. */
export function syncScript(): Extension {
    return [syncScriptLanguage, syntaxHighlighting(highlight)];
}
