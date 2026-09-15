/**
 * BibTeX in and out (`Note.md` §7.10).
 *
 * A literature source is stored as fields (`model.ts`), not as a blob of BibTeX, because the fields
 * are what a citation, a search and the agent read. BibTeX is therefore an **interchange format** at
 * both ends: it is how an entry arrives from a publisher's "cite this" button, and how it leaves for
 * a LaTeX bibliography. This module is the whole of that conversion and knows nothing about the UI.
 *
 * **What it does not do:** BibTeX is a programming language with `@string` macros, concatenation and
 * `@preamble`, and a full implementation is a parser generator's job. This reads what publishers
 * actually emit — `@type{key, field = {value}}`, `"value"`, bare numbers, nested braces, one entry or
 * two hundred — and skips the rest instead of guessing. What it skips, it says: {@link parseBibtex}
 * returns the entries it understood, and an entry it could not read is absent rather than mangled.
 */

export interface BibtexEntry {
    /** `article`, `book`, `inproceedings`, … lower-cased. */
    type: string;
    /** The citation key: `knuth1984`. */
    key: string;
    /** Field name (lower-cased) to value, with LaTeX braces and escapes resolved. */
    fields: Record<string, string>;
}

/** Every entry in a `.bib` file, in order. */
export function parseBibtex(source: string): BibtexEntry[] {
    const entries: BibtexEntry[] = [];
    let index = 0;

    while (index < source.length) {
        const at = source.indexOf("@", index);
        if (at < 0) {
            break;
        }
        const parsed = parseEntry(source, at);
        if (!parsed) {
            index = at + 1;
            continue;
        }
        if (parsed.entry) {
            entries.push(parsed.entry);
        }
        index = parsed.next;
    }
    return entries;
}

function parseEntry(source: string, at: number): { entry?: BibtexEntry; next: number } | undefined {
    const header = /^@([A-Za-z]+)\s*[{(]/.exec(source.slice(at));
    if (!header) {
        return undefined;
    }
    const type = header[1].toLowerCase();
    let index = at + header[0].length;
    const closer = header[0].endsWith("(") ? ")" : "}";

    // `@comment`, `@preamble` and `@string` are not sources; skip the block they open.
    if (type === "comment" || type === "preamble" || type === "string") {
        return { next: skipBlock(source, index, closer) };
    }

    const keyEnd = findAny(source, index, [",", "}", ")"]);
    if (keyEnd < 0) {
        return undefined;
    }
    const key = source.slice(index, keyEnd).trim();
    index = keyEnd + 1;

    const fields: Record<string, string> = {};
    while (index < source.length) {
        index = skipSpace(source, index);
        if (source[index] === "}" || source[index] === ")") {
            index += 1;
            break;
        }
        const name = /^([A-Za-z][A-Za-z0-9_+:-]*)\s*=\s*/.exec(source.slice(index));
        if (!name) {
            // Something unreadable inside the entry: give up on the rest of it rather than on the
            // file, and keep whatever fields were already understood.
            index = skipBlock(source, index, closer);
            break;
        }
        index += name[0].length;
        const value = readValue(source, index);
        if (!value) {
            break;
        }
        fields[name[1].toLowerCase()] = cleanValue(value.text);
        index = skipSpace(source, value.next);
        if (source[index] === ",") {
            index += 1;
        }
    }

    return { entry: key ? { type, key, fields } : undefined, next: index };
}

function readValue(source: string, start: number): { text: string; next: number } | undefined {
    let index = skipSpace(source, start);
    const opener = source[index];

    if (opener === "{") {
        let depth = 0;
        const from = index;
        for (; index < source.length; index += 1) {
            if (source[index] === "\\") {
                index += 1;
                continue;
            }
            if (source[index] === "{") {
                depth += 1;
            } else if (source[index] === "}") {
                depth -= 1;
                if (depth === 0) {
                    return { text: source.slice(from + 1, index), next: index + 1 };
                }
            }
        }
        return undefined;
    }

    if (opener === '"') {
        const from = index;
        for (index += 1; index < source.length; index += 1) {
            if (source[index] === "\\") {
                index += 1;
                continue;
            }
            if (source[index] === '"') {
                return { text: source.slice(from + 1, index), next: index + 1 };
            }
        }
        return undefined;
    }

    // A bare value: a number, or a macro name this parser does not resolve. Kept verbatim — a `year`
    // of `2024` is the overwhelmingly common case and losing it would be worse than any macro.
    const bare = /^[^,}\n)]+/.exec(source.slice(index));
    return bare ? { text: bare[0].trim(), next: index + bare[0].length } : undefined;
}

function skipSpace(source: string, index: number): number {
    while (index < source.length && /\s/.test(source[index])) {
        index += 1;
    }
    return index;
}

function findAny(source: string, from: number, characters: string[]): number {
    for (let index = from; index < source.length; index += 1) {
        if (characters.includes(source[index])) {
            return index;
        }
    }
    return -1;
}

/**
 * The end of a block opened by `{` or `(`, from just inside it.
 *
 * Only the opener's own kind of bracket is counted, and braces always. This used to count `(` and `{`
 * as one depth, so a `@comment{see (below}` — a parenthesis in prose, which is what comments hold —
 * never closed, and every entry after it in the file was swallowed as part of the comment. A `(`-block
 * also skips its quoted strings, because `@string(publisher = "MIT (Cambridge")` is the same accident.
 */
function skipBlock(source: string, from: number, closer: "}" | ")"): number {
    let braces = 0;
    let quoted = false;
    for (let index = from; index < source.length; index += 1) {
        const character = source[index];
        if (character === "\\") {
            index += 1;
        } else if (closer === ")" && braces === 0 && character === '"') {
            quoted = !quoted;
        } else if (quoted) {
            continue;
        } else if (character === "{") {
            braces += 1;
        } else if (character === "}") {
            if (closer === "}" && braces === 0) {
                return index + 1;
            }
            braces = Math.max(0, braces - 1);
        } else if (character === ")" && closer === ")" && braces === 0) {
            return index + 1;
        }
    }
    return source.length;
}

/**
 * The accents and braces that survive a copy from a publisher's site.
 *
 * Deliberately a short table rather than a LaTeX interpreter: these six cover German and the Nordic
 * languages, which is what the corpus is (§7.6), and anything else is left as it was written so that
 * a round trip does not quietly destroy it.
 */
const escapes: [RegExp, string][] = [
    [/\\"\{?([aouAOUeiy])\}?/g, "$1̈"],
    [/\\'\{?([aeiouyAEIOUY])\}?/g, "$1́"],
    [/\\`\{?([aeiouAEIOU])\}?/g, "$1̀"],
    [/\\\^\{?([aeiouAEIOU])\}?/g, "$1̂"],
    [/\\~\{?([anoANO])\}?/g, "$1̃"],
    [/\\ss\{?\}?/g, "ß"],
    [/\{\\&\}|\\&/g, "&"],
    [/\\%/g, "%"],
    [/\\_/g, "_"],
    [/\\\$/g, "$"]
];

/**
 * HTML entities, which have no business in BibTeX and arrive in it constantly.
 *
 * Crossref's own records carry them — `Knowledge Discovery &amp; Data Mining` is what doi.org
 * answers for a KDD paper — because the metadata was deposited as XML and never decoded. Leaving
 * them is how `&amp;` ends up printed in a citation, which is the one place the reader is certain to
 * see it. `&amp;` is decoded last so that `&amp;lt;` becomes `&lt;` rather than `<`.
 */
function decodeEntities(text: string): string {
    return text
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;|&#0?39;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
        .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&amp;/g, "&");
}

function cleanValue(value: string): string {
    let text = value;
    for (const [pattern, replacement] of escapes) {
        text = text.replace(pattern, replacement);
    }
    // Braces that only protected capitalisation — `{DNA}` — mean nothing outside LaTeX.
    text = text.replace(/[{}]/g, "");
    return decodeEntities(text).normalize("NFC").replace(/\s+/g, " ").trim();
}

// --- writing --------------------------------------------------------------------------------------

/** The order publishers and JabRef both use; anything else follows, alphabetically. */
const fieldOrder = [
    "author",
    "title",
    "journal",
    "booktitle",
    "editor",
    "publisher",
    "institution",
    "school",
    "year",
    "volume",
    "number",
    "pages",
    "doi",
    "url",
    "isbn",
    "issn",
    "abstract",
    "keywords",
    "note"
];

/**
 * One entry as `.bib` text.
 *
 * Values are wrapped in braces and never in quotes, which is what makes a value containing a quote
 * (a title with `"` in it) safe without escaping anything. Empty fields are dropped rather than
 * written as `{}` — an empty field in a bibliography is noise that bibtex then warns about.
 */
export function formatBibtex(entry: BibtexEntry): string {
    const names = [
        ...fieldOrder.filter((name) => entry.fields[name]),
        ...Object.keys(entry.fields)
            .filter((name) => !fieldOrder.includes(name) && entry.fields[name])
            .sort()
    ];
    const lines = names.map((name) => `  ${name} = {${entry.fields[name]}}`);
    return `@${entry.type || "misc"}{${entry.key || "key"},\n${lines.join(",\n")}\n}`;
}

/**
 * A citation key for an entry that arrived without one: `sutton2018` — first author's surname and
 * the year, which is the convention every style guide converges on and what a person would type.
 */
export function suggestKey(fields: Record<string, string>, fallback: string): string {
    const author = (fields.author ?? "").split(/\s+and\s+/)[0] ?? "";
    const surname = author.includes(",") ? author.split(",")[0] : (author.split(/\s+/).pop() ?? "");
    const year = /\d{4}/.exec(fields.year ?? "")?.[0] ?? "";
    const key = `${surname}${year}`.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
    return key || fallback.replace(/[^A-Za-z0-9]/g, "").toLowerCase() || "source";
}
