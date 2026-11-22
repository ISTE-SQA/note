import { toAst } from "./ast.js";
import type { EmbedRef } from "./embeds.js";
import { findEmbeds } from "./embeds.js";
import { astToHtml, htmlCarriesFormatting, htmlToMarkdown } from "./html.js";

/**
 * The canonical clipboard payload (§7.1). Copy/paste fidelity is a first-class requirement, and the
 * reason it can be met at all is that the document *is* markdown source (ADR 0001): a fragment is a
 * substring plus the ids it mentions, so `text/plain` is the substring unmodified and pasting our
 * own payload back is an identity.
 *
 * `text/html` is for everyone else — mail, chat, a wiki, another editor — and is where fidelity is
 * best-effort. `embeds` is not derivable-and-therefore-redundant: the paste target uses it to check
 * access and copy the referenced containers before it has parsed anything.
 */

export const FRAGMENT_MIME = "application/x-note-fragment";

export interface NoteFragment {
    version: 1;
    source: string;
    embeds: EmbedRef[];
}

/** The clipboard payload for a markdown substring, with each embedded container listed once per mode. */
export function createFragment(source: string): NoteFragment {
    const seen = new Set<string>();
    const embeds: EmbedRef[] = [];
    for (const { ref } of findEmbeds(source)) {
        const key = `${ref.containerId}:${ref.mode}`;
        if (!seen.has(key)) {
            seen.add(key);
            embeds.push(ref);
        }
    }
    return { version: 1, source, embeds };
}

/** The fragment as the string put on the clipboard under {@link FRAGMENT_MIME}; {@link parseFragment} reads it back. */
export function serializeFragment(fragment: NoteFragment): string {
    return JSON.stringify(fragment);
}

/**
 * Anything can be on a clipboard, including a payload from a newer version of Note or a string that
 * merely claims our mime type, so this validates rather than casts and returns null instead of
 * throwing — a bad payload must fall through to the next flavour, not break the paste.
 */
export function parseFragment(payload: string): NoteFragment | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) {
        return null;
    }
    const candidate = parsed as Partial<NoteFragment>;
    if (candidate.version !== 1 || typeof candidate.source !== "string") {
        return null;
    }
    const embeds: EmbedRef[] = [];
    for (const ref of Array.isArray(candidate.embeds) ? candidate.embeds : []) {
        if (
            typeof ref === "object" &&
            ref !== null &&
            typeof (ref as EmbedRef).containerId === "string" &&
            ((ref as EmbedRef).mode === "embed" || (ref as EmbedRef).mode === "link")
        ) {
            embeds.push({
                containerId: (ref as EmbedRef).containerId,
                mode: (ref as EmbedRef).mode
            });
        }
    }
    return { version: 1, source: candidate.source, embeds };
}

export interface FragmentFlavours {
    [FRAGMENT_MIME]: string;
    "text/html": string;
    "text/plain": string;
}

/** The three flavours a copy writes, in decreasing fidelity. */
export function fragmentFlavours(fragment: NoteFragment): FragmentFlavours {
    return {
        [FRAGMENT_MIME]: serializeFragment(fragment),
        "text/html": astToHtml(toAst(fragment.source)),
        "text/plain": fragment.source
    };
}

/**
 * The paste side: the best flavour a clipboard offers, as markdown source. `text/plain` last and
 * verbatim — plain text that happens to contain markdown syntax is markdown as far as we are
 * concerned, which is the same assumption the editor makes about everything the user types.
 */
export function readFragment(data: { [mime: string]: string }): string {
    const own = data[FRAGMENT_MIME];
    if (own !== undefined) {
        const fragment = parseFragment(own);
        if (fragment) {
            return fragment.source;
        }
    }
    const html = data["text/html"];
    const plain = data["text/plain"];
    // Markdown copied from a code editor comes with html that is the same text, coloured — VS Code
    // does this for a plain-text file as well as a markdown one. Converting that html escapes every
    // `**`, `#` and `|` in it, so when the html says nothing the plain text does not, the plain text
    // is what was copied.
    if (html !== undefined && html.trim() !== "" && !(plain && !htmlCarriesFormatting(html))) {
        return htmlToMarkdown(html);
    }
    return plain ?? "";
}
