import type { CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import { inLiteral } from "@note/editor-document";
import { searchCustomEmoji, type CustomEmoji } from "./custom-emoji";

/**
 * `:par` offers `:partyparrot:` — the server's custom emoji in the composer's completion menu, beside
 * the standard ones the editor already offers (`emoji-complete.ts` in `@note/editor-document`).
 *
 * The same rule for when it opens — a colon at the start of a word and two characters — and the same
 * output, the shortcode, which is what RocketChat is sent and what it draws. Found by name and alias.
 */
const TYPED = /(?:^|[\s([{"'*_~])(:[^\s:]*)$/;

/** How many the menu lists. Past this, another letter is quicker than scrolling. */
const SHOWN = 20;

/** Completion of the server's custom emoji after a `:` and enough of a name, outside code. */
export function customEmojiCompletions(list: () => readonly CustomEmoji[]): CompletionSource {
    return (context: CompletionContext): CompletionResult | null => {
        const emoji = list();
        if (emoji.length === 0) {
            return null;
        }
        const line = context.state.doc.lineAt(context.pos);
        const typed = TYPED.exec(context.state.sliceDoc(Math.max(line.from, context.pos - 64), context.pos))?.[1];
        if (!typed || (typed.length < 3 && !context.explicit) || inLiteral(context.state, context.pos)) {
            return null;
        }
        const found = searchCustomEmoji(emoji, typed.slice(1)).slice(0, SHOWN);
        if (found.length === 0) {
            return null;
        }
        return {
            from: context.pos - typed.length,
            filter: false,
            options: found.map((entry, index) => ({
                label: `:${entry.name}:`,
                apply: `:${entry.name}:`,
                detail: "custom",
                type: "custom-emoji",
                // Above the standard ones a name also matches: a server's own emoji is the one meant.
                boost: 50 - index
            }))
        };
    };
}
