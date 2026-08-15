import { lookup as lookupDns } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Turning "something a person pasted" into a BibTeX entry (`Note.md` §7.10).
 *
 * This is the whole reason the literature plugin has a **backend service** (D9): every source here
 * is a foreign origin, and plugin code in the browser is held to `connect-src 'self'` (D4). So the
 * browser sends the string, the platform checks the caller's permission on the container and
 * forwards, and this module does the fetching — which is also the only place a URL a *user* typed is
 * ever fetched by this system, hence {@link assertFetchable} below.
 *
 * Four sources, chosen because they cover what people actually paste and because none of them needs
 * an API key:
 *
 * - **DOI** — `https://doi.org/<doi>` with `Accept: application/x-bibtex`. Content negotiation is
 *   part of the DOI system, so this one call covers Crossref, DataCite and mEDRA alike and returns
 *   the publisher's own BibTeX rather than something reassembled from fields.
 * - **arXiv** — the Atom API. A preprint often has no DOI, and when it has one the arXiv record
 *   names it, so this returns an entry that is useful on its own and upgradeable later.
 * - **ISBN** — Open Library, which is free, has no key and answers for most books in print.
 * - **A URL** — read the page's `citation_*` meta tags (the Highwire convention every publisher and
 *   repository emits), or a DOI if one is in the markup, and follow that instead.
 *
 * Everything ends as **BibTeX text**, not as fields: the plugin already has a parser the whole
 * feature is built on (`src/bibtex.ts`), and one representation crossing the wire means one thing to
 * test. The client parses what comes back exactly as it parses a paste.
 */

export type Identifier =
    | { kind: "doi"; value: string }
    | { kind: "arxiv"; value: string }
    | { kind: "isbn"; value: string }
    | { kind: "url"; value: string }
    | { kind: "bibtex"; value: string }
    | { kind: "unknown"; value: string };

const doiPattern = /\b(10\.\d{4,9}\/[-._;()/:a-z0-9]+)\b/i;
const arxivPattern = /\b(?:arxiv[:\s/]*)?(\d{4}\.\d{4,5})(v\d+)?\b/i;
const oldArxivPattern = /\b([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?\b/i;
const isbnPattern = /\b(?:isbn[:\s]*)?((?:97[89][-\s]?)?(?:\d[-\s]?){9}[\dxX])\b/i;

/**
 * What a pasted string is.
 *
 * Order matters and is not alphabetical: a DOI inside an arXiv URL should be read as the DOI, an
 * arXiv URL as arXiv rather than as a generic page, and anything with an `@type{` in it as BibTeX
 * before any of that — somebody pasting a whole entry has already answered the question.
 */
export function identify(input: string): Identifier {
    const text = input.trim();
    if (!text) {
        return { kind: "unknown", value: "" };
    }
    if (/@[a-z]+\s*[{(]/i.test(text)) {
        return { kind: "bibtex", value: text };
    }

    const doi = doiPattern.exec(text);
    if (doi) {
        // A trailing bracket or full stop is punctuation from the sentence it was copied out of, not
        // part of the name. DOIs may legitimately contain brackets, so only unbalanced ones go.
        return { kind: "doi", value: trimPunctuation(doi[1]) };
    }

    const arxivUrl = /arxiv\.org\/(?:abs|pdf)\/([^\s?#]+)/i.exec(text);
    if (arxivUrl) {
        return { kind: "arxiv", value: arxivUrl[1].replace(/\.pdf$/i, "") };
    }
    if (/^https?:\/\//i.test(text)) {
        return { kind: "url", value: text.split(/\s/)[0] };
    }

    const arxiv = arxivPattern.exec(text) ?? oldArxivPattern.exec(text);
    if (arxiv && (/arxiv/i.test(text) || arxivPattern.test(text.trim()))) {
        return { kind: "arxiv", value: arxiv[1] + (arxiv[2] ?? "") };
    }

    const isbn = isbnPattern.exec(text);
    if (isbn) {
        const digits = isbn[1].replace(/[-\s]/g, "");
        if (isValidIsbn(digits)) {
            return { kind: "isbn", value: digits };
        }
    }
    return { kind: "unknown", value: text };
}

function trimPunctuation(doi: string): string {
    let value = doi.replace(/[.,;]+$/, "");
    while (value.endsWith(")") && (value.match(/\(/g)?.length ?? 0) < (value.match(/\)/g)?.length ?? 0)) {
        value = value.slice(0, -1);
    }
    return value;
}

/** The check digit, so that a phone number or an order reference is not looked up as a book. */
export function isValidIsbn(digits: string): boolean {
    if (digits.length === 10) {
        const sum = [...digits].reduce((total, character, index) => {
            const value = character.toLowerCase() === "x" ? 10 : Number(character);
            return total + value * (10 - index);
        }, 0);
        return sum % 11 === 0;
    }
    if (digits.length === 13) {
        const sum = [...digits].reduce(
            (total, character, index) => total + Number(character) * (index % 2 === 0 ? 1 : 3),
            0
        );
        return sum % 10 === 0;
    }
    return false;
}

// --- fetching ---------------------------------------------------------------------------------

export interface LookupResult {
    bibtex: string;
    /** Which source answered, for the line the UI shows under the box. */
    from: "doi" | "arxiv" | "isbn" | "url" | "bibtex";
    /**
     * Where the paper itself is, when the answer said so.
     *
     * A citation without the paper is a card in a drawer, and the whole reason to paste an arXiv id
     * rather than type six fields is that the thing wanted is the PDF. arXiv always has one; a page
     * has one when it emits `citation_pdf_url`, which is the same Highwire tag the fields come from.
     * A DOI does not — `doi.org` answers with BibTeX and says nothing about where the bytes are, and
     * guessing at a publisher's URL scheme is how a reference manager ends up downloading paywall
     * notices.
     */
    pdfUrl?: string;
    /** What to call the file. arXiv's id, a publisher's last path segment; never a whole title. */
    pdfName?: string;
}

export interface LookupDeps {
    fetch: typeof globalThis.fetch;
    /** Overridden in tests, where a hostname must not be resolved for real. */
    assertFetchable?: (url: string) => Promise<void>;
    /** Crossref asks callers to identify themselves; a contact address gets the polite pool. */
    userAgent?: string;
}

const defaultUserAgent = "Note/0.1 (literature plugin; +https://github.com/)";

export async function lookup(input: string, deps: LookupDeps): Promise<LookupResult> {
    const identifier = identify(input);
    switch (identifier.kind) {
        case "bibtex":
            return { bibtex: identifier.value, from: "bibtex" };
        case "doi":
            return { bibtex: await fromDoi(identifier.value, deps), from: "doi" };
        case "arxiv":
            return { ...(await fromArxiv(identifier.value, deps)), from: "arxiv" };
        case "isbn":
            return { bibtex: await fromIsbn(identifier.value, deps), from: "isbn" };
        case "url":
            return { ...(await fromUrl(identifier.value, deps)), from: "url" };
        default:
            throw new Error(
                "That is not a DOI, an arXiv id, an ISBN, a URL or a BibTeX entry. Paste one of those, " +
                    "or fill the fields in by hand."
            );
    }
}

async function get(url: string, deps: LookupDeps, headers: Record<string, string> = {}): Promise<Response> {
    await (deps.assertFetchable ?? assertFetchable)(url);
    const response = await deps.fetch(url, {
        redirect: "follow",
        headers: { "user-agent": deps.userAgent ?? defaultUserAgent, ...headers },
        signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
        throw new Error(`${new URL(url).host} answered ${response.status}`);
    }
    return response;
}

async function fromDoi(doi: string, deps: LookupDeps): Promise<string> {
    const response = await get(`https://doi.org/${encodeURI(doi)}`, deps, {
        accept: "application/x-bibtex; charset=utf-8"
    });
    const text = (await response.text()).trim();
    if (!/^@/.test(text)) {
        throw new Error(`The DOI ${doi} did not resolve to a BibTeX record`);
    }
    return text;
}

/**
 * arXiv's Atom feed, read with regular expressions rather than an XML parser.
 *
 * The feed is machine-generated, the five fields wanted are flat, and the alternative is a
 * dependency in a plugin service that exists to make four HTTP calls. If arXiv ever changes the
 * shape, this fails loudly on the missing title rather than silently on a wrong one.
 */
async function fromArxiv(id: string, deps: LookupDeps): Promise<Omit<LookupResult, "from">> {
    const clean = id.replace(/^arxiv[:/]*/i, "");
    const response = await get(
        `http://export.arxiv.org/api/query?id_list=${encodeURIComponent(clean)}&max_results=1`,
        deps
    );
    const feed = await response.text();
    const entry = /<entry>([\s\S]*?)<\/entry>/.exec(feed)?.[1];
    if (!entry) {
        throw new Error(`arXiv has nothing for ${clean}`);
    }

    const title = tag(entry, "title");
    if (!title) {
        throw new Error(`arXiv's answer for ${clean} had no title in it`);
    }
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)].map((match) =>
        decode(match[1])
    );
    const published = tag(entry, "published") ?? "";
    const year = /^(\d{4})/.exec(published)?.[1] ?? "";
    const doi = tag(entry, "arxiv:doi");
    const primary = /<arxiv:primary_category[^>]*term="([^"]+)"/.exec(entry)?.[1] ?? "";
    const version = /<id>[\s\S]*?abs\/([^\s<]+)<\/id>/.exec(entry)?.[1] ?? clean;

    const fields: [string, string][] = [
        ["author", authors.join(" and ")],
        ["title", title],
        ["year", year],
        ["eprint", version],
        ["archivePrefix", "arXiv"],
        ["primaryClass", primary],
        ["url", `https://arxiv.org/abs/${version}`],
        ["abstract", tag(entry, "summary") ?? ""],
        ["doi", doi ?? ""]
    ];
    const key = `${(authors[0] ?? "arxiv").split(/\s+/).pop()?.toLowerCase() ?? "arxiv"}${year}`.replace(
        /[^a-z0-9]/g,
        ""
    );
    return {
        bibtex: bibtex("misc", key || "arxiv", fields),
        // Every arXiv record has one, at a fixed address, with the version in it — so the file that
        // lands is the version this entry cites rather than whatever is newest the day it is opened.
        pdfUrl: `https://arxiv.org/pdf/${version}`,
        pdfName: `${version}.pdf`
    };
}

async function fromIsbn(isbn: string, deps: LookupDeps): Promise<string> {
    const response = await get(`https://openlibrary.org/isbn/${isbn}.json`, deps, { accept: "application/json" });
    const book = (await response.json()) as {
        title?: string;
        subtitle?: string;
        publishers?: string[];
        publish_date?: string;
        number_of_pages?: number;
        authors?: { key: string }[];
    };
    if (!book.title) {
        throw new Error(`Open Library has no book for ISBN ${isbn}`);
    }

    // Authors are references; resolving them is a second call each, and a book has one or two.
    const names: string[] = [];
    for (const author of book.authors ?? []) {
        try {
            const person = (await (
                await get(`https://openlibrary.org${author.key}.json`, deps, { accept: "application/json" })
            ).json()) as { name?: string };
            if (person.name) {
                names.push(person.name);
            }
        } catch {
            // A book whose author record is missing is still a book worth citing.
        }
    }

    const year = /(\d{4})/.exec(book.publish_date ?? "")?.[1] ?? "";
    const title = book.subtitle ? `${book.title}: ${book.subtitle}` : book.title;
    const key = `${(names[0] ?? title).split(/\s+/).pop()?.toLowerCase() ?? "book"}${year}`.replace(/[^a-z0-9]/g, "");
    return bibtex("book", key || "book", [
        ["author", names.join(" and ")],
        ["title", title],
        ["publisher", book.publishers?.[0] ?? ""],
        ["year", year],
        ["isbn", isbn],
        ["pages", book.number_of_pages ? `1--${book.number_of_pages}` : ""],
        ["url", `https://openlibrary.org/isbn/${isbn}`]
    ]);
}

/**
 * A page: its DOI if it names one, otherwise its Highwire `citation_*` meta tags.
 *
 * Publishers, arXiv, PubMed Central, most repositories and every journal platform emit those tags —
 * they are what reference managers have read for fifteen years, which is exactly why a "just paste
 * the link" box can work at all.
 */
async function fromUrl(url: string, deps: LookupDeps): Promise<Omit<LookupResult, "from">> {
    // `followSafely`, not `get`: this is the one address the *user* chose, so every redirect hop is
    // re-checked rather than trusted because the first hostname was public.
    const response = await followSafely(url, deps, { accept: "text/html,application/xhtml+xml" });
    const html = (await response.text()).slice(0, 500_000);

    // The page's own tag, resolved against the page in case it is relative. Kept even when the DOI
    // answers for the metadata: Crossref knows the fields and only the page knows where the PDF is.
    const declared = meta(html, "citation_pdf_url");
    const pdf = declared ? pdfLocation(declared, response.url || url) : {};

    const declaredDoi = meta(html, "citation_doi") ?? doiPattern.exec(html)?.[1];
    if (declaredDoi) {
        return { bibtex: await fromDoi(trimPunctuation(declaredDoi), deps), ...pdf };
    }

    const title =
        meta(html, "citation_title") ?? meta(html, "og:title") ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    if (!title) {
        throw new Error("That page names no DOI and no citation metadata");
    }
    const authors = metaAll(html, "citation_author");
    const date = meta(html, "citation_publication_date") ?? meta(html, "citation_date") ?? "";
    const year = /(\d{4})/.exec(date)?.[1] ?? "";
    const journal = meta(html, "citation_journal_title") ?? meta(html, "citation_conference_title") ?? "";
    const key = `${(authors[0] ?? new URL(url).hostname).split(/\s+/).pop()?.toLowerCase() ?? "web"}${year}`.replace(
        /[^a-z0-9]/g,
        ""
    );

    return {
        bibtex: bibtex(journal ? "article" : "misc", key || "web", [
            ["author", authors.join(" and ")],
            ["title", decode(title).trim()],
            ["journal", journal],
            ["year", year],
            ["volume", meta(html, "citation_volume") ?? ""],
            ["number", meta(html, "citation_issue") ?? ""],
            ["pages", pages(html)],
            ["publisher", meta(html, "citation_publisher") ?? ""],
            ["url", url],
            ["urldate", new Date().toISOString().slice(0, 10)]
        ]),
        ...pdf
    };
}

/**
 * A `citation_pdf_url` turned into an address and a filename, or nothing at all.
 *
 * Relative tags are common enough to be worth resolving, and a tag that is neither http nor https —
 * a `file:`, a stray title, an empty attribute — is dropped here rather than carried to the guard as
 * something that reads like an offer.
 */
function pdfLocation(declared: string, base: string): { pdfUrl?: string; pdfName?: string } {
    let resolved: URL;
    try {
        resolved = new URL(declared, base);
    } catch {
        return {};
    }
    if (resolved.protocol !== "https:" && resolved.protocol !== "http:") {
        return {};
    }
    const last = resolved.pathname.split("/").filter(Boolean).pop() ?? "";
    const name = /\.pdf$/i.test(last) ? last : `${last || "paper"}.pdf`;
    return { pdfUrl: resolved.toString(), pdfName: decodeURIComponent(name) };
}

// --- the paper itself --------------------------------------------------------------------------

export interface DownloadedPdf {
    bytes: Uint8Array;
    contentType: string;
}

/**
 * Fetches a PDF a lookup pointed at, and refuses anything that is not one.
 *
 * **The bytes are checked, not the promise.** A publisher that wants a login answers a PDF URL with
 * `200 text/html` and a sign-in page, arXiv answers a bad id with an HTML error, and a proxy in the
 * way answers with its own notice — all of which would otherwise be stored as `attention.pdf` and
 * open as a broken file some weeks later. `%PDF-` is the only thing that settles it.
 *
 * The read is bounded and incremental for the same reason the guard exists: `content-length` is a
 * claim by the far end, and a fetch that streams for ever is a plugin service that stops answering.
 */
export async function downloadPdf(url: string, deps: LookupDeps, maxBytes: number): Promise<DownloadedPdf> {
    const response = await followSafely(url, deps, { accept: "application/pdf,*/*" });
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`That PDF is ${Math.round(declared / 1_000_000)} MB, which is more than this will fetch`);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (!reader) {
        throw new Error("That address answered with nothing");
    }
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`That PDF is larger than ${Math.round(maxBytes / 1_000_000)} MB, so it was left alone`);
        }
        chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    if (!startsWithPdf(bytes)) {
        throw new Error(`${new URL(url).host} answered with something that is not a PDF`);
    }
    return { bytes, contentType: "application/pdf" };
}

function startsWithPdf(bytes: Uint8Array): boolean {
    // "%PDF-". The header is allowed a little junk in front of it by the spec, and every reader
    // tolerates it, so the first few bytes are searched rather than compared.
    const header = [0x25, 0x50, 0x44, 0x46, 0x2d];
    for (let start = 0; start <= Math.min(bytes.length - header.length, 1024); start += 1) {
        if (header.every((byte, index) => bytes[start + index] === byte)) {
            return true;
        }
    }
    return false;
}

function pages(html: string): string {
    const first = meta(html, "citation_firstpage");
    const last = meta(html, "citation_lastpage");
    return first && last ? `${first}--${last}` : (first ?? "");
}

// --- little helpers ----------------------------------------------------------------------------

function tag(xml: string, name: string): string | undefined {
    const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(xml);
    return match ? decode(match[1]).replace(/\s+/g, " ").trim() : undefined;
}

function meta(html: string, name: string): string | undefined {
    const pattern = new RegExp(
        `<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']|` +
            `<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`,
        "i"
    );
    const match = pattern.exec(html);
    const value = match?.[1] ?? match?.[2];
    return value ? decode(value).trim() : undefined;
}

function metaAll(html: string, name: string): string[] {
    const pattern = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, "gi");
    return [...html.matchAll(pattern)].map((match) => decode(match[1]).trim()).filter(Boolean);
}

function decode(text: string): string {
    return text
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&amp;/g, "&");
}

function bibtex(type: string, key: string, fields: [string, string][]): string {
    const lines = fields
        .filter(([, value]) => value && value.trim())
        .map(([name, value]) => `  ${name} = {${value.replace(/[{}]/g, "").trim()}}`);
    return `@${type}{${key},\n${lines.join(",\n")}\n}`;
}

// --- the guard ---------------------------------------------------------------------------------

/**
 * Refuses anything that is not a public HTTP(S) address.
 *
 * This service fetches a URL **a user typed**, from inside the network the platform runs in, which is
 * the textbook shape of an SSRF: without this, "import from URL" is a way to ask the server to GET
 * `http://169.254.169.254/latest/meta-data/` or a colleague's admin panel and hand back the body.
 *
 * The hostname is resolved here rather than pattern-matched, because `http://127.0.0.1.nip.io/` and a
 * DNS name pointing at 10.x are not textually private. This does not close the redirect hole on its
 * own — `fetch` follows redirects itself and a public host may redirect to a private one — so it is
 * paired with a redirect-following fetch only for the *fixed* sources above; a user-supplied URL is
 * checked here and every hop is re-checked by {@link followSafely}.
 */
export async function assertFetchable(url: string): Promise<void> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("That is not a URL this can fetch");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Only http and https addresses can be imported");
    }
    const addresses = isIP(parsed.hostname)
        ? [{ address: parsed.hostname }]
        : await lookupDns(parsed.hostname, { all: true }).catch(() => {
              throw new Error(`${parsed.hostname} could not be resolved`);
          });
    for (const { address } of addresses) {
        if (isPrivate(address)) {
            throw new Error(`${parsed.hostname} resolves to a private address, which this will not fetch`);
        }
    }
}

/** RFC 1918 and friends, plus IPv6's equivalents. */
export function isPrivate(address: string): boolean {
    if (isIP(address) === 6) {
        const value = address.toLowerCase();
        return (
            value === "::1" ||
            value === "::" ||
            value.startsWith("fc") ||
            value.startsWith("fd") ||
            value.startsWith("fe80") ||
            value.startsWith("::ffff:")
        );
    }
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
        return true;
    }
    const [a, b] = parts;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

/**
 * `fetch`, following redirects by hand so that every hop is checked.
 *
 * Used for the one case that takes a user's URL. The fixed sources (doi.org, arXiv, Open Library) are
 * fetched with the platform's own redirect following, because their hostnames are ours to trust and
 * doi.org's whole job is to redirect.
 */
export async function followSafely(url: string, deps: LookupDeps, headers: Record<string, string>): Promise<Response> {
    let current = url;
    for (let hop = 0; hop < 5; hop += 1) {
        await (deps.assertFetchable ?? assertFetchable)(current);
        const response = await deps.fetch(current, {
            redirect: "manual",
            headers: { "user-agent": deps.userAgent ?? defaultUserAgent, ...headers },
            signal: AbortSignal.timeout(15_000)
        });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
            current = new URL(location, current).toString();
            continue;
        }
        if (!response.ok) {
            throw new Error(`${new URL(current).host} answered ${response.status}`);
        }
        return response;
    }
    throw new Error("That address redirects too many times");
}
