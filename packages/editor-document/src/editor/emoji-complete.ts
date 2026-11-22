import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { emojiNamed, searchEmoji } from "@note/editor-model";

/**
 * `:ta` offers 🎉 `:tada:` — emoji completion, in the same menu the slash commands use.
 *
 * It opens where RocketChat's composer opens its own: a colon at the start of a word followed by two
 * letters. One letter is too early — `:D` and `:P` are how people type faces — and a colon after a
 * word is punctuation, which is why "Note: this" never opens a menu.
 *
 * What it writes is the shortcode, never the character, because the shortcode is the document's
 * source and what RocketChat is sent (`@note/editor-model`'s `emoji.ts`).
 */

/** A colon at the start of the text or after a space or opening punctuation, then a name so far. */
const TYPED = /(?:^|[\s([{"'*_~])(:[a-z0-9_+\-ñ]*)$/i;

/** Inside these, a colon is somebody's code or somebody's URL. */
const LITERAL = new Set(["InlineCode", "FencedCode", "CodeText", "CodeBlock", "URL", "Autolink", "Embed"]);

/**
 * Completion source for `:name` emoji shortcodes: opens after a colon at the start of a word and two
 * letters (or on explicit request), never inside code or a URL, and inserts the shortcode.
 */
export function emojiCompletions(context: CompletionContext): CompletionResult | null {
    const line = context.state.doc.lineAt(context.pos);
    const typed = TYPED.exec(context.state.sliceDoc(Math.max(line.from, context.pos - 64), context.pos))?.[1];
    if (!typed || (typed.length < 3 && !context.explicit)) {
        return null;
    }
    if (inLiteral(context.state, context.pos)) {
        return null;
    }
    const found = searchEmoji(typed.slice(1));
    if (found.length === 0) {
        return null;
    }
    return {
        from: context.pos - typed.length,
        // Ranked by `searchEmoji`, which knows about alternates and keywords; CodeMirror's own filter
        // would drop 👍 for `:+1` because the label it would match against is `:thumbsup:`.
        filter: false,
        options: found.map((emoji) => ({ label: `:${emoji.name}:`, apply: `:${emoji.name}:`, type: "emoji" }))
    };
}

/** Whether `pos` is inside code, a URL or an embed — somewhere a typed `:` or `@` is only a character. */
export function inLiteral(state: EditorState, pos: number): boolean {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
    while (node) {
        if (LITERAL.has(node.name)) {
            return true;
        }
        node = node.parent;
    }
    return false;
}

/** The character beside an emoji's name in the menu. Null for every other option — a slash command. */
export function emojiOptionGlyph(completion: Completion): Node | null {
    if (completion.type !== "emoji") {
        return null;
    }
    const emoji = emojiNamed(completion.label);
    if (!emoji) {
        return null;
    }
    const glyph = document.createElement("span");
    glyph.className = "cm-note-emoji-option";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = emoji.char;
    return glyph;
}
