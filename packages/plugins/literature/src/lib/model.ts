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
     * any of it (ADR 0024).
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

/** Every entry in a `.bib` paste, ready to become containers. */
export function parseSources(bibtex: string): { title: string; source: SourceFields }[] {
    return parseBibtex(bibtex).map(fromBibtex);
}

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
    const people = author
        .split(/\s+and\s+/i)
        .map((name) => name.trim())
        .filter(Boolean);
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
