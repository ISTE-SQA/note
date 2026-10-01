import type { CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import { Facet, type Extension } from "@codemirror/state";
import { inLiteral } from "./emoji-complete.js";
import { completionSources } from "./slash.js";

/**
 * `@an` offers Anna Berg `@anna` — mention completion, in the same menu as slash commands and emoji.
 *
 * It opens where RocketChat's own composer opens it: on the `@` itself, at the start of a word. An `@`
 * after a word is an address (`me@example.com`), and inside code it is a decorator, so neither opens
 * a menu. What it writes is the handle, because `@handle` is what the chat server reads as a mention.
 *
 * The host decides who can be mentioned and in what order — a chat room puts the people who spoke
 * last first. This only matches what was typed against both halves of a person: the handle and the
 * name people actually know them by.
 */
export interface Mentionable {
    username: string;
    /** The display name. Empty when the server has none, and the handle stands in for it. */
    name: string;
}

/** An `@` at the start of the text or after a space or opening punctuation, then a handle so far. */
const TYPED = /(?:^|[\s([{"'*_~])(@[\p{L}\p{N}._-]*)$/u;

/** How many people the menu draws. Past this, typing another letter is quicker than scrolling. */
const SHOWN = 20;

/**
 * The people matching `query`, best first: a handle starting with it, then a name with a word starting
 * with it, then either containing it. The host's order breaks ties, which is how the people who spoke
 * last stay above everybody else with the same score.
 */
export function matchMentions(people: readonly Mentionable[], query: string, cap = SHOWN): Mentionable[] {
    const needle = query.toLowerCase();
    const ranked: { person: Mentionable; score: number; index: number }[] = [];
    const seen = new Set<string>();
    people.forEach((person, index) => {
        if (!person.username || seen.has(person.username)) {
            return;
        }
        seen.add(person.username);
        const score = scoreOf(person, needle);
        if (score !== undefined) {
            ranked.push({ person, score, index });
        }
    });
    ranked.sort((left, right) => left.score - right.score || left.index - right.index);
    return ranked.slice(0, cap).map((entry) => entry.person);
}

function scoreOf(person: Mentionable, needle: string): number | undefined {
    if (!needle) {
        return 0;
    }
    const username = person.username.toLowerCase();
    const name = person.name.toLowerCase();
    if (username.startsWith(needle)) {
        return 0;
    }
    if (name.split(/\s+/).some((word) => word.startsWith(needle)) || name.startsWith(needle)) {
        return 1;
    }
    if (username.includes(needle) || name.includes(needle)) {
        return 2;
    }
    return undefined;
}

/** The completion source for `people`, which is asked each time so it can change while the editor lives. */
export function mentionCompletions(people: () => readonly Mentionable[]): CompletionSource {
    return (context: CompletionContext): CompletionResult | null => {
        const line = context.state.doc.lineAt(context.pos);
        const typed = TYPED.exec(context.state.sliceDoc(Math.max(line.from, context.pos - 64), context.pos))?.[1];
        if (!typed || inLiteral(context.state, context.pos)) {
            return null;
        }
        const found = matchMentions(people(), typed.slice(1));
        if (found.length === 0) {
            return null;
        }
        return {
            from: context.pos - typed.length,
            // Ranked above, against the name as well as the handle; CodeMirror's own filter would
            // match only the label, and "@Ber" would never find `@anna` Berg.
            filter: false,
            options: found.map((person) => ({
                label: `@${person.username}`,
                displayLabel: person.name || person.username,
                detail: `@${person.username}`,
                // The space is RocketChat's own: a mention is a word, and the next one follows it.
                apply: `@${person.username} `,
                type: "mention"
            }))
        };
    };
}

/**
 * Who this editor can mention, for whatever offers them outside the completion menu — the phone's
 * keyboard panel (`keyboard-tools.ts`).
 */
export const mentionPeople = Facet.define<() => readonly Mentionable[], (() => readonly Mentionable[]) | undefined>({
    combine: (values) => values.at(-1)
});

/** Mention completion as an extension, for a host's editor extensions. */
export function mentions(people: () => readonly Mentionable[]): Extension {
    return [completionSources.of(mentionCompletions(people)), mentionPeople.of(people)];
}
