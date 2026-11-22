import { formatBibtex, parseBibtex, suggestKey, type BibtexEntry } from "./bibtex.js";

/**
 * What a literature source is (`Note.md` §7.10) — "roughly JabRef's model", which is to say: a type,
 * a citation key, and a bag of named fields.
 *
 * **The bag is the model.** A schema of its own would have to name every field BibTeX has, and then
 * lose the ones it did not — a source imported with `eprint`, `archiveprefix` and `series` would come
 * back out without them, which makes this plugin a lossy step in somebody's bibliography. So the
 * fields are stored as they arrive, the form knows which of them are worth a labelled box, and
 * everything else is still there, still editable, and still exported.
 *
 * Stored in `container.config` for the reason the calendar's events are: these are short values one
 * person sets, the platform's rule for such things is last-write-wins, and a citation is read far
 * more often than it is written.
 */

export interface SourceFields {
    /** `article`, `book`, `inproceedings`, … */
    entryType: string;
    citationKey: string;
    /** BibTeX field names to values. `title` is kept in step with the container's own title. */
    fields: Record<string, string>;
    /**
     * The `document` container holding what *we* think about this source, once anybody has written
     * any of it (ADR 0021).
     *
     * Deliberately not a BibTeX field. `note` is one, and it goes out in the `.bib` file to whoever
     * receives it; this is the reading notes, the argument with the paper, the figure worth stealing
     * — a page of your own, which is why it is a document and why it has embeds.
     */
    commentId: string | null;
}

/** The fields the form gives a labelled box to, in the order it draws them. */
export const knownFields = [
    "author",
    "year",
    "journal",
    "booktitle",
    "publisher",
    "volume",
    "number",
    "pages",
    "doi",
    "url",
    "abstract",
    "keywords",
    "note"
] as const;

export const entryTypes = [
    "article",
    "book",
    "inbook",
    "incollection",
    "inproceedings",
    "mastersthesis",
    "phdthesis",
    "techreport",
    "unpublished",
    "misc"
] as const;

const entryLabels: Record<string, string> = {
    article: "Journal article",
    book: "Book",
    inbook: "Book chapter",
    incollection: "Chapter in a collection",
    inproceedings: "Conference paper",
    conference: "Conference paper",
    mastersthesis: "Master's thesis",
    phdthesis: "PhD thesis",
    techreport: "Technical report",
    unpublished: "Unpublished"
};

/** What an entry type is called by somebody who does not write BibTeX. `misc` says nothing, so it is "". */
export function entryLabel(entryType: string): string {
    return entryLabels[entryType.toLowerCase()] ?? "";
}

/** A source's config read into its fields, accepting the bibliographic fields flat as well as nested. */
export function readSource(config: unknown, title = ""): SourceFields {
    const raw = (config ?? {}) as Record<string, unknown>;
    const fields: Record<string, string> = {};
    /*
     * A bibliographic field written **flat**, which is how the agent writes them.
     *
     * `agentSchema` declares `author`, `year`, `doi`, `url` and `abstract` as properties of its own,
     * because a model asked for a paper answers with a paper and not with a nested object — and
     * `operations/fields.ts` puts every property that is not `title`, `content` or `append` straight
     * into `container.config`. So what arrives is `config.author`, and this function used to read
     * `config.fields.author` and nothing else: measured on 2026-08-24, a source the assistant created
     * with author, year, DOI and abstract all correctly supplied projected as
     * "Deep Residual Learning for Image Recognition." — the title and a full stop.
     *
     * Read first so that `fields` wins where both are present: the nested object is what this
     * plugin's own form and its BibTeX importer write, and it is the shape of record.
     */
    for (const name of knownFields) {
        const value = raw[name];
        if (typeof value === "string" && value.trim()) {
            fields[name] = value;
        }
    }
    if (raw.fields && typeof raw.fields === "object") {
        for (const [name, value] of Object.entries(raw.fields as Record<string, unknown>)) {
            if (typeof value === "string" && value.trim()) {
                fields[name.toLowerCase()] = value;
            }
        }
    }
    if (title) {
        fields.title = title;
    }
    return {
        entryType: typeof raw.entryType === "string" && raw.entryType ? raw.entryType.toLowerCase() : "misc",
        citationKey: typeof raw.citationKey === "string" ? raw.citationKey : "",
        fields,
        commentId: typeof raw.commentId === "string" && raw.commentId.length > 0 ? raw.commentId : null
    };
}

/** What a source's fields are written into its config as. */
export function sourceConfig(source: SourceFields): Record<string, unknown> {
    return {
        entryType: source.entryType,
        citationKey: source.citationKey,
        fields: source.fields,
        commentId: source.commentId
    };
}

/** A BibTeX entry read into this shape. The title becomes the container's title. */
export function fromBibtex(entry: BibtexEntry): { title: string; source: SourceFields } {
    const fields = { ...entry.fields };
    const title = fields.title ?? "";
    return {
        title,
        source: {
            entryType: entry.type || "misc",
            citationKey: entry.key || suggestKey(fields, title),
            fields,
            commentId: null
        }
    };
}

/**
 * What a lookup did to a record that already had something in it (ADR 0073).
 *
 * `filled` is what the lookup supplied and the record did not have; `kept` is where the two disagreed
 * and the record won. Both are reported rather than applied silently, because the second one is a
 * statement about somebody's typing and they are entitled to know it was not taken.
 */
export interface SourceMerge {
    source: SourceFields;
    title: string;
    filled: string[];
    kept: { field: string; mine: string; theirs: string }[];
}

/**
 * A looked-up record folded **into** the one that is already here, rather than over it (ADR 0073).
 *
 * The rule is one line: what is here wins, what is missing is filled in. It used to be a wholesale
 * replace, and the cost of that was invisible until it bit — a source somebody had typed a page
 * number and a note into, filled in from its DOI, came back as whatever Crossref happens to hold and
 * the hand-typed fields were gone with no undo. Crossref is right about a journal's name far more
 * often than a person is; it is not more right about what *this reader* wrote down, and there is no
 * way to tell those two apart from in here.
 *
 * `title` follows the same rule and is worth stating separately because it is the container's, not a
 * field: a record still called "Untitled source" takes the looked-up title, and one somebody has
 * named keeps its name.
 *
 * A field the record holds as an empty string counts as missing — that is what the form writes when
 * a box is cleared (`setField`).
 */
export function mergeSource(
    current: SourceFields,
    currentTitle: string,
    imported: SourceFields,
    importedTitle: string,
    untitled = "Untitled source"
): SourceMerge {
    const fields = { ...current.fields };
    const filled: string[] = [];
    const kept: { field: string; mine: string; theirs: string }[] = [];

    for (const [name, value] of Object.entries(imported.fields)) {
        if (!value.trim()) {
            continue;
        }
        const mine = (fields[name] ?? "").trim();
        if (!mine) {
            fields[name] = value;
            filled.push(name);
        } else if (mine !== value.trim()) {
            kept.push({ field: name, mine, theirs: value.trim() });
        }
    }

    const blankTitle = !currentTitle.trim() || currentTitle.trim() === untitled;
    const title = blankTitle && importedTitle ? importedTitle : currentTitle;
    if (blankTitle && importedTitle) {
        filled.push("title");
    } else if (!blankTitle && importedTitle && importedTitle.trim() !== currentTitle.trim()) {
        kept.push({ field: "title", mine: currentTitle.trim(), theirs: importedTitle.trim() });
    }

    return {
        source: {
            // The type and the key are the lookup's only where this record has not been given one. A
            // citation key is a name somebody uses in a paper they are writing; changing it under
            // them breaks every `\cite` they have typed.
            entryType: current.entryType || imported.entryType,
            citationKey: current.citationKey || imported.citationKey,
            fields,
            // Never the lookup's: the comment is a page of our own about this source, and an import
            // is not a reason to lose it.
            commentId: current.commentId
        },
        title,
        filled,
        kept
    };
}

/** Every entry in a `.bib` paste, ready to become containers. */
export function parseSources(bibtex: string): { title: string; source: SourceFields }[] {
    return parseBibtex(bibtex).map(fromBibtex);
}

/** One source as a BibTeX entry, with the container's title and a suggested key when it has none. */
export function toBibtex(source: SourceFields, title: string): string {
    const fields = { ...source.fields };
    if (title) {
        fields.title = title;
    }
    return formatBibtex({
        type: source.entryType || "misc",
        key: source.citationKey || suggestKey(fields, title),
        fields
    });
}

// --- citations --------------------------------------------------------------------------------------

/**
 * "Sutton, R. & Barto, A. (2018)". Surnames and initials, `et al.` past three.
 *
 * BibTeX names authors in two shapes — `Surname, Given` and `Given Surname` — and both are common in
 * the same file. Getting this wrong turns "Richard S. Sutton" into "S., R." on half a bibliography,
 * which is why it is here with tests rather than inline in a component.
 */
export function formatAuthors(author: string): string {
    const people = splitAuthors(author);
    if (people.length === 0) {
        return "";
    }
    const shown = people.slice(0, 3).map(shortName);
    const rest = people.length > 3 ? " et al." : "";
    if (shown.length === 1) {
        return shown[0] + rest;
    }
    return `${shown.slice(0, -1).join(", ")} & ${shown[shown.length - 1]}${rest}`;
}

/** One author string's people, in order, as they were written. */
function splitAuthors(author: string): string[] {
    return author
        .split(/\s+and\s+/i)
        .map((name) => name.trim())
        .filter(Boolean);
}

function nameParts(name: string): { surname: string; given: string } {
    if (name.includes(",")) {
        const [surname = "", ...rest] = name.split(",").map((part) => part.trim());
        return { surname, given: rest.join(" ").trim() };
    }
    const words = name.split(/\s+/);
    return { surname: words.pop() ?? name, given: words.join(" ") };
}

/**
 * Every author, in full and the way they are read aloud — "Richard S. Sutton", not "Sutton, R." —
 * for the read view's byline, where there is room for the whole list and nobody is counting
 * characters. BibTeX's `others` ("… and others") is the citation's own "et al." and is kept as such.
 */
export function authorNames(author: string): string[] {
    return splitAuthors(author).map((name) => {
        if (name.toLowerCase() === "others") {
            return "et al.";
        }
        const { surname, given } = nameParts(name);
        return given ? `${given} ${surname}` : surname;
    });
}

/**
 * Who a name is, for telling whether two records share an author: the surname and the first initial,
 * folded. A shelf imported from three publishers has "He, Kaiming", "Kaiming He" and "K. He" for one
 * person, and all three must find each other.
 */
export function authorKey(name: string): string {
    const { surname, given } = nameParts(name.trim());
    const fold = (text: string): string =>
        text
            .normalize("NFD")
            .replace(/\p{M}/gu, "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]/gu, "");
    return `${fold(surname)}|${fold(given).slice(0, 1)}`;
}

/** Whether `name` is one of the record's authors, by {@link authorKey}. */
export function hasAuthor(author: string, name: string): boolean {
    const wanted = authorKey(name);
    return splitAuthors(author).some((person) => authorKey(person) === wanted);
}

function shortName(name: string): string {
    const [surname, given] = name.includes(",")
        ? name.split(",").map((part) => part.trim())
        : [name.split(/\s+/).pop() ?? name, name.split(/\s+/).slice(0, -1).join(" ")];
    const initials = given
        .split(/[\s.]+/)
        .filter(Boolean)
        .map((part) => `${part[0].toUpperCase()}.`)
        .join(" ");
    return initials ? `${surname}, ${initials}` : surname;
}

/** The one-line citation an `embed` renders and `toText` writes. */
export function formatCitation(source: SourceFields, title: string): string {
    const fields = source.fields;
    const parts: string[] = [];
    const authors = formatAuthors(fields.author ?? "");
    if (authors) {
        parts.push(authors);
    }
    if (fields.year) {
        parts.push(`(${fields.year})`);
    }
    if (title) {
        parts.push(`${title}.`);
    }

    const where = fields.journal || fields.booktitle || fields.publisher || fields.school || fields.institution;
    if (where) {
        const volume = fields.volume ? ` ${fields.volume}` : "";
        const number = fields.number ? `(${fields.number})` : "";
        const pages = fields.pages ? `, ${fields.pages}` : "";
        parts.push(`${where}${volume}${number}${pages}.`);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Where this source can be reached, if anywhere: a DOI is a URL once it has a resolver in front. */
export function sourceUrl(source: SourceFields): string {
    const { doi, url } = source.fields;
    if (doi) {
        return doi.startsWith("http") ? doi : `https://doi.org/${doi.replace(/^doi:/i, "")}`;
    }
    return url && /^https?:\/\//i.test(url) ? url : "";
}

/** The text projection (§5): the citation, then the abstract, then the keywords. */
export function sourceToText(source: SourceFields, title: string): string {
    const lines = [formatCitation(source, title)];
    const url = sourceUrl(source);
    if (url) {
        lines.push(url);
    }
    if (source.fields.abstract) {
        lines.push("", source.fields.abstract);
    }
    if (source.fields.keywords) {
        lines.push("", `Keywords: ${source.fields.keywords}`);
    }
    return lines.join("\n").trim();
}
