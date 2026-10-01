import type { SourceFields } from "./model.js";

/**
 * Where a source can be followed to, as the read view draws it (§7.10).
 *
 * A record names its paper several ways at once — a DOI, an arXiv id, an ISBN, a PubMed id, a page —
 * and each of them is an identifier *with a resolver in front of it*. The form shows them as the text
 * somebody typed; the read view shows them as the places they lead, which is what they are for.
 *
 * Pure and free like the rest of `lib/`: no `ctx`, so the tests can read every rule here.
 */

export type SourceLinkKind = "doi" | "arxiv" | "arxiv-pdf" | "isbn" | "pmid" | "url";

export interface SourceLink {
    kind: SourceLinkKind;
    /** What kind of place: "DOI", "arXiv", "Link". */
    label: string;
    /** The identifier itself, or the host a plain link goes to. */
    value: string;
    href: string;
}

const web = /^https?:\/\//i;

/** `10.1109/…` from `doi:10.1109/…`, `https://doi.org/10.1109/…` or the bare thing. */
export function bareDoi(doi: string): string {
    return doi
        .trim()
        .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
        .replace(/^doi:\s*/i, "");
}

/** The arXiv id a record names, if it is an arXiv record — `eprint` alone is any preprint server's. */
export function arxivId(fields: Record<string, string>): string {
    const prefix = (fields.archiveprefix ?? fields.eprinttype ?? "").trim().toLowerCase();
    const eprint = (fields.eprint ?? "").trim();
    if (eprint && prefix === "arxiv") {
        return eprint.replace(/^arxiv:\s*/i, "");
    }
    // A record written by hand often has the abstract page and nothing else.
    const fromUrl = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:\.pdf)?(?:[?#].*)?$/i.exec(
        fields.url ?? ""
    );
    return fromUrl?.[1] ?? "";
}

function host(url: string): string {
    try {
        return new URL(url).host.replace(/^www\./, "");
    } catch {
        return url;
    }
}

/**
 * Every place this record leads, in the order a reader reaches for them: the publisher's copy, the
 * preprint, the book, the medical record, and then whatever page it links to.
 *
 * **The `url` is dropped when it is one of the others.** The arXiv importer writes the abstract page
 * as `url`, and Open Library's writes the book's page — so drawing both would be one place twice under
 * two names.
 */
export function sourceLinks(source: SourceFields): SourceLink[] {
    const fields = source.fields;
    const links: SourceLink[] = [];

    const doi = bareDoi(fields.doi ?? "");
    if (doi) {
        links.push({ kind: "doi", label: "DOI", value: doi, href: `https://doi.org/${doi}` });
    }
    const arxiv = arxivId(fields);
    if (arxiv) {
        links.push({ kind: "arxiv", label: "arXiv", value: arxiv, href: `https://arxiv.org/abs/${arxiv}` });
        links.push({ kind: "arxiv-pdf", label: "arXiv PDF", value: arxiv, href: `https://arxiv.org/pdf/${arxiv}` });
    }
    const isbn = (fields.isbn ?? "").replace(/[^\dxX]/g, "");
    if (isbn.length === 10 || isbn.length === 13) {
        links.push({
            kind: "isbn",
            label: "ISBN",
            value: fields.isbn!.trim(),
            href: `https://openlibrary.org/isbn/${isbn}`
        });
    }
    const pmid = (fields.pmid ?? "").trim();
    if (/^\d{4,9}$/.test(pmid)) {
        links.push({ kind: "pmid", label: "PubMed", value: pmid, href: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` });
    }

    const url = unwrapUrl(fields.url ?? "");
    if (web.test(url) && !links.some((link) => samePlace(link.href, url))) {
        links.push({ kind: "url", label: "Link", value: host(url), href: url });
    }
    return links;
}

/** The same page, give or take the scheme, a `www.`, a trailing slash and an arXiv version suffix. */
function samePlace(left: string, right: string): boolean {
    const normal = (url: string): string =>
        url
            .toLowerCase()
            .replace(/^https?:\/\/(www\.)?/, "")
            .replace(/\/+$/, "")
            .replace(/(arxiv\.org\/(?:abs|pdf)\/[^/]+?)v\d+$/, "$1");
    return normal(left) === normal(right);
}

/** `\url{https://…}` is how BibTeX writes a link inside `howpublished` and `note`. */
function unwrapUrl(value: string): string {
    return value.trim().replace(/^\\url\{(.*)\}$/, "$1");
}

// --- links inside any field ---------------------------------------------------------------------------

export type TextPart = { text: string; href?: undefined } | { text: string; href: string };

const urlInText = /\\url\{(https?:\/\/[^}\s]+)\}|(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])/gi;

/**
 * A field's value as text with its links marked, for the details list and the `note` paragraph.
 *
 * A DOI field is a link even though it is not written as one, and so is `url`; anything else is a
 * link only where it contains an address. `\url{…}` is unwrapped, because nobody reading the page wants
 * the LaTeX around it.
 */
export function linkify(value: string, field = ""): TextPart[] {
    if (field === "doi") {
        const doi = bareDoi(value);
        return doi ? [{ text: doi, href: `https://doi.org/${doi}` }] : [{ text: value }];
    }
    const parts: TextPart[] = [];
    let last = 0;
    for (const match of value.matchAll(urlInText)) {
        const href = match[1] ?? match[2]!;
        if (match.index > last) {
            parts.push({ text: value.slice(last, match.index) });
        }
        parts.push({ text: href, href });
        last = match.index + match[0].length;
    }
    if (last < value.length) {
        parts.push({ text: value.slice(last) });
    }
    return parts;
}
