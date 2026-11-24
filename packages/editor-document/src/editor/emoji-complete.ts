import {
    insertCompletionText,
    pickedCompletion,
    type Completion,
    type CompletionContext,
    type CompletionResult
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Facet, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { emojiBand, emojiNamed, searchEmoji } from "@note/editor-model";
import { emojiUse } from "../emoji-usage.js";
import type { PictureEmoji } from "./keyboard-target.js";

/**
 * `:ta` offers 🎉 `:tada:` — emoji completion, in the same menu the slash commands use, with a chat
 * server's custom emoji (drawn from their pictures) in the same ranked list.
 *
 * It opens where RocketChat's composer opens its own: a colon at the start of a word followed by two
 * characters. One is too early — `:D` and `:P` are how people type faces — and a colon after a word is
 * punctuation, which is why "Note: this" never opens a menu.
 *
 * **One ranking for both kinds.** Custom emoji used to come from a source of their own, which
 * CodeMirror lists wholly before the next source when neither filters — so `:smi` offered a server's
 * `:bigsmile:` above `:smile:`. Now a name *starting* with what was typed beats one merely containing
 * it whichever table it is in, and within that, the emoji this person uses most come first — by the
 * one record every picker keeps (`emoji-usage.ts`: reactions, picks here, the phone's panel).
 *
 * What it writes is the shortcode, never the character, because the shortcode is the document's
 * source and what RocketChat is sent (`@note/editor-model`'s `emoji.ts`).
 */

/**
 * The host's own emoji, found by what was searched for — a chat server's custom emoji (RocketChat's
 * composer). Read by the completion menu and by the phone keyboard's emoji panel, which the shell draws
 * and so cannot ask the host itself.
 */
export const hostEmoji = Facet.define<
    (query: string) => PictureEmoji[],
    ((query: string) => PictureEmoji[]) | undefined
>({
    combine: (values) => values.at(-1)
});

/** A colon at the start of the text or after a space or opening punctuation, then a name so far. */
const TYPED = /(?:^|[\s([{"'*_~])(:[^\s:]*)$/;

/** What a standard name can be made of; anything else can only be a host's own emoji. */
const STANDARD = /^[a-z0-9_+\-ñ]*$/i;

/** How many the menu lists. Past this, another letter is quicker than scrolling. */
const SHOWN = 50;

/** Inside these, a colon is somebody's code or somebody's URL. */
const LITERAL = new Set(["InlineCode", "FencedCode", "CodeText", "CodeBlock", "URL", "Autolink", "Embed"]);

/** An emoji option; `picture` is set for a host's own emoji, which has no character. */
interface EmojiCompletion extends Completion {
    picture?: string;
}

/** One emoji that matched, before ranking. `band` is {@link emojiBand}'s; `order` the tie-break. */
interface Candidate {
    name: string;
    band: number;
    order: number;
    picture?: string;
}

/**
 * Completion source for `:name` emoji shortcodes: opens after a colon at the start of a word and two
 * characters (or on explicit request), never inside code or a URL, and inserts the shortcode.
 */
export function emojiCompletions(context: CompletionContext): CompletionResult | null {
    const line = context.state.doc.lineAt(context.pos);
    const typed = TYPED.exec(context.state.sliceDoc(Math.max(line.from, context.pos - 64), context.pos))?.[1];
    if (!typed || (typed.length < 3 && !context.explicit) || inLiteral(context.state, context.pos)) {
        return null;
    }
    const found = rankEmoji(candidates(context.state, typed.slice(1)), new Map(Object.entries(emojiUse.scores())));
    if (found.length === 0) {
        return null;
    }
    return {
        from: context.pos - typed.length,
        // Ranked here, which knows about alternates, aliases and use; CodeMirror's own filter would
        // drop 👍 for `:+1` because the label it would match against is `:thumbsup:`.
        filter: false,
        options: found.slice(0, SHOWN).map(option)
    };
}

/** The standard and the host's emoji matching `query`, each with its band. */
function candidates(state: EditorState, query: string): Candidate[] {
    const needle = query.toLowerCase();
    const found: Candidate[] = [];
    if (STANDARD.test(needle)) {
        for (const emoji of searchEmoji(needle, SHOWN)) {
            found.push({ name: emoji.name, band: emojiBand(emoji, needle) ?? 4, order: emoji.order });
        }
    }
    const host = state.facet(hostEmoji)?.(query) ?? [];
    host.forEach((emoji, index) => {
        found.push({ name: emoji.name, band: pictureBand(emoji, needle), order: index, picture: emoji.src });
    });
    return found;
}

/** {@link emojiBand}'s bands for a host's emoji, which has a name and aliases and no keywords. */
function pictureBand(emoji: PictureEmoji, needle: string): number {
    const name = emoji.name.toLowerCase();
    if (name === needle) {
        return 0;
    }
    if (name.startsWith(needle)) {
        return 1;
    }
    return (emoji.aliases ?? []).some((alias) => alias.toLowerCase().startsWith(needle)) ? 2 : 3;
}

/**
 * Best first: a name starting with the query (itself included) before an alias starting with it,
 * before a name containing it, before a keyword. Within one of those, the most used first; then the
 * exact name, the shortest — the one least beyond what was typed, so `:smi` is 😄 before 😃 and before a
 * server's `:smilecat:` — a host's own over a standard one (a server's emoji is the one meant), and the
 * table's order. A name in both tables is offered once, as the host's.
 */
function rankEmoji(found: readonly Candidate[], usage: ReadonlyMap<string, number>): Candidate[] {
    const group = (band: number): number => Math.max(0, band - 1);
    const seen = new Set<string>();
    return [...found]
        .sort(
            (a, b) =>
                group(a.band) - group(b.band) ||
                (usage.get(b.name) ?? 0) - (usage.get(a.name) ?? 0) ||
                a.band - b.band ||
                a.name.length - b.name.length ||
                Number(!a.picture) - Number(!b.picture) ||
                a.order - b.order
        )
        .filter((candidate) => !seen.has(candidate.name) && seen.add(candidate.name));
}

/** The menu's option for one emoji; picking it writes the shortcode and counts it as used. */
function option(candidate: Candidate): EmojiCompletion {
    const label = `:${candidate.name}:`;
    return {
        label,
        type: "emoji",
        ...(candidate.picture ? { picture: candidate.picture, detail: "custom" } : {}),
        apply: (view: EditorView, completion: Completion, from: number, to: number) => {
            emojiUse.remember(candidate.name);
            view.dispatch({
                ...insertCompletionText(view.state, label, from, to),
                annotations: pickedCompletion.of(completion)
            });
        }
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

/**
 * The character — or a host's picture — beside an emoji's name in the menu. Null for every other
 * option, such as a slash command.
 */
export function emojiOptionGlyph(completion: Completion): Node | null {
    if (completion.type !== "emoji") {
        return null;
    }
    const picture = (completion as EmojiCompletion).picture;
    if (picture) {
        const image = document.createElement("img");
        image.className = "cm-note-emoji-option cm-note-emoji-option-picture";
        image.alt = "";
        image.src = picture;
        return image;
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
