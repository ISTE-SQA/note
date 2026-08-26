import {
    downloadPdf,
    identify,
    isPrivate,
    isValidIsbn,
    lookup,
    searchByTitle,
    type LookupDeps
} from "../service/sources.js";
import { parseBibtex } from "../src/lib/bibtex.js";
import { describe, expect, it } from "vitest";

/**
 * The import path (§7.10), against recorded answers rather than the internet: a suite that fetches
 * `doi.org` fails on a train, and what is being tested here is the reading, not the network.
 *
 * `assertFetchable` is stubbed for the same reason — it resolves hostnames, and the point of its own
 * tests below is the decision it makes, not DNS.
 */

function fakeFetch(routes: Record<string, { body: string; status?: number; headers?: Record<string, string> }>) {
    const calls: string[] = [];
    const fetcher = (async (input: string | URL) => {
        const url = String(input);
        calls.push(url);
        const match = Object.keys(routes).find((route) => url.startsWith(route));
        if (!match) {
            return new Response("not found", { status: 404 });
        }
        const { body, status = 200, headers = {} } = routes[match];
        return new Response(body, { status, headers });
    }) as unknown as typeof globalThis.fetch;
    return { fetcher, calls };
}

function deps(routes: Parameters<typeof fakeFetch>[0]): LookupDeps & { calls: string[] } {
    const { fetcher, calls } = fakeFetch(routes);
    return { fetch: fetcher, assertFetchable: async () => {}, calls };
}

describe("identify", () => {
    it("reads a bare DOI, a doi: prefix and a doi.org URL", () => {
        expect(identify("10.1145/3292500.3330701")).toEqual({ kind: "doi", value: "10.1145/3292500.3330701" });
        expect(identify("doi:10.1038/nature12373")).toEqual({ kind: "doi", value: "10.1038/nature12373" });
        expect(identify("https://doi.org/10.1038/nature12373")).toEqual({ kind: "doi", value: "10.1038/nature12373" });
    });

    it("takes the DOI out of a sentence, without its full stop", () => {
        expect(identify("See 10.1038/nature12373. It is the one.")).toEqual({
            kind: "doi",
            value: "10.1038/nature12373"
        });
    });

    it("reads arXiv ids in the shapes people paste", () => {
        expect(identify("arXiv:1706.03762")).toEqual({ kind: "arxiv", value: "1706.03762" });
        expect(identify("1706.03762v5")).toEqual({ kind: "arxiv", value: "1706.03762v5" });
        expect(identify("https://arxiv.org/abs/1706.03762")).toEqual({ kind: "arxiv", value: "1706.03762" });
        expect(identify("https://arxiv.org/pdf/2401.00001.pdf")).toEqual({ kind: "arxiv", value: "2401.00001" });
    });

    it("reads an ISBN, hyphenated or not, and refuses a number that is not one", () => {
        expect(identify("978-0-201-89683-1")).toEqual({ kind: "isbn", value: "9780201896831" });
        expect(identify("ISBN 0201896834")).toEqual({ kind: "isbn", value: "0201896834" });
        expect(identify("1234567890123")).toEqual({ kind: "unknown", value: "1234567890123" });
    });

    it("prefers BibTeX over anything inside it", () => {
        expect(identify("@article{k, doi = {10.1038/nature12373}}").kind).toBe("bibtex");
    });

    it("prefers a DOI over the URL that carries it", () => {
        expect(identify("https://dl.acm.org/doi/10.1145/3292500.3330701").kind).toBe("doi");
    });

    it("falls back to the page for a URL with no identifier in it", () => {
        expect(identify("https://example.org/a-paper")).toEqual({ kind: "url", value: "https://example.org/a-paper" });
    });

    it("says so when it is none of those", () => {
        expect(identify("the paper about attention").kind).toBe("unknown");
        expect(identify("   ").kind).toBe("unknown");
    });

    it("validates ISBN check digits", () => {
        expect(isValidIsbn("9780201896831")).toBe(true);
        expect(isValidIsbn("0201896834")).toBe(true);
        expect(isValidIsbn("9780201896832")).toBe(false);
    });
});

describe("lookup", () => {
    it("passes BibTeX straight through without a request", async () => {
        const context = deps({});
        const result = await lookup("@book{k, title = {T}}", context);
        expect(result.from).toBe("bibtex");
        expect(context.calls).toEqual([]);
    });

    it("asks doi.org for BibTeX and returns what it says", async () => {
        const context = deps({
            "https://doi.org/": { body: "@inproceedings{Akiba_2019, title={Optuna}, year={2019}}" }
        });
        const result = await lookup("10.1145/3292500.3330701", context);
        expect(context.calls[0]).toBe("https://doi.org/10.1145/3292500.3330701");
        expect(parseBibtex(result.bibtex)[0].fields.title).toBe("Optuna");
    });

    it("refuses a DOI that resolves to a web page instead of a record", async () => {
        const context = deps({ "https://doi.org/": { body: "<!doctype html><title>Not found</title>" } });
        await expect(lookup("10.9999/nope", context)).rejects.toThrow(/did not resolve/);
    });

    const arxivFeed = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v5</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need</title>
    <summary>The dominant sequence transduction models are based on recurrent networks.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <arxiv:primary_category term="cs.CL"/>
  </entry>
</feed>`;

    it("builds an entry from the arXiv feed", async () => {
        const context = deps({ "http://export.arxiv.org/api/query": { body: arxivFeed } });
        const result = await lookup("arXiv:1706.03762", context);
        const [entry] = parseBibtex(result.bibtex);
        expect(entry.type).toBe("misc");
        expect(entry.key).toBe("vaswani2017");
        expect(entry.fields.author).toBe("Ashish Vaswani and Noam Shazeer");
        expect(entry.fields.title).toBe("Attention Is All You Need");
        expect(entry.fields.eprint).toBe("1706.03762v5");
        expect(entry.fields.primaryclass).toBe("cs.CL");
    });

    it("carries the DOI when arXiv knows one", async () => {
        const withDoi = arxivFeed.replace("</entry>", "<arxiv:doi>10.1000/xyz</arxiv:doi></entry>");
        const context = deps({ "http://export.arxiv.org/api/query": { body: withDoi } });
        const result = await lookup("1706.03762", context);
        expect(parseBibtex(result.bibtex)[0].fields.doi).toBe("10.1000/xyz");
    });

    it("says so when arXiv has nothing", async () => {
        const context = deps({ "http://export.arxiv.org/api/query": { body: "<feed></feed>" } });
        await expect(lookup("arXiv:9999.99999", context)).rejects.toThrow(/nothing for/);
    });

    it("builds a book from Open Library, resolving its authors", async () => {
        const context = deps({
            "https://openlibrary.org/isbn/": {
                body: JSON.stringify({
                    title: "The TeXbook",
                    publishers: ["Addison-Wesley"],
                    publish_date: "January 1, 1984",
                    number_of_pages: 483,
                    authors: [{ key: "/authors/OL1A" }]
                })
            },
            "https://openlibrary.org/authors/": { body: JSON.stringify({ name: "Donald E. Knuth" }) }
        });
        const result = await lookup("978-0-201-13447-6", context);
        const [entry] = parseBibtex(result.bibtex);
        expect(entry.type).toBe("book");
        expect(entry.fields.author).toBe("Donald E. Knuth");
        expect(entry.fields.year).toBe("1984");
        expect(entry.fields.publisher).toBe("Addison-Wesley");
    });

    it("still returns the book when its author record is missing", async () => {
        const context = deps({
            "https://openlibrary.org/isbn/": {
                body: JSON.stringify({ title: "A book", authors: [{ key: "/authors/OL9A" }] })
            }
        });
        const [entry] = parseBibtex((await lookup("978-0-201-13447-6", context)).bibtex);
        expect(entry.fields.title).toBe("A book");
        expect(entry.fields.author).toBeUndefined();
    });

    const page = `<html><head>
        <meta name="citation_title" content="A paper about things">
        <meta name="citation_author" content="Weber, Alice">
        <meta name="citation_author" content="Fischer, Bob">
        <meta name="citation_journal_title" content="Journal of Things">
        <meta name="citation_publication_date" content="2024/03/11">
        <meta name="citation_volume" content="12"><meta name="citation_issue" content="3">
        <meta name="citation_firstpage" content="41"><meta name="citation_lastpage" content="58">
    </head></html>`;

    it("reads a page's citation meta tags", async () => {
        const context = deps({ "https://example.org/": { body: page } });
        const result = await lookup("https://example.org/a-paper", context);
        const [entry] = parseBibtex(result.bibtex);
        expect(entry.type).toBe("article");
        expect(entry.fields.author).toBe("Weber, Alice and Fischer, Bob");
        expect(entry.fields.journal).toBe("Journal of Things");
        expect(entry.fields.pages).toBe("41--58");
        expect(entry.fields.url).toBe("https://example.org/a-paper");
    });

    it("follows a page's own DOI rather than reassembling its tags", async () => {
        const context = deps({
            "https://example.org/": { body: `<meta name="citation_doi" content="10.1038/nature12373">` },
            "https://doi.org/": { body: "@article{real2013, title={The real record}}" }
        });
        const result = await lookup("https://example.org/a-paper", context);
        expect(result.from).toBe("url");
        expect(parseBibtex(result.bibtex)[0].key).toBe("real2013");
        expect(context.calls).toContain("https://doi.org/10.1038/nature12373");
    });

    it("says so when a page carries no metadata at all", async () => {
        const context = deps({ "https://example.org/": { body: "<html><body>hello</body></html>" } });
        await expect(lookup("https://example.org/nothing", context)).rejects.toThrow(/no DOI and no citation/);
    });

    it("refuses something that is not an identifier", async () => {
        await expect(lookup("the one about attention", deps({}))).rejects.toThrow(/not a DOI/);
    });
});

describe("where the paper is", () => {
    const arxivFeed = `<feed xmlns:arxiv="http://arxiv.org/schemas/atom"><entry>
        <id>http://arxiv.org/abs/1706.03762v5</id>
        <title>Attention Is All You Need</title>
        <author><name>Ashish Vaswani</name></author>
    </entry></feed>`;

    it("points at the arXiv PDF for the version the entry cites", async () => {
        const context = deps({ "http://export.arxiv.org/api/query": { body: arxivFeed } });
        const result = await lookup("arXiv:1706.03762", context);
        // The id given had no version; what is cited, and therefore what is fetched, does.
        expect(result.pdfUrl).toBe("https://arxiv.org/pdf/1706.03762v5");
        expect(result.pdfName).toBe("1706.03762v5.pdf");
    });

    it("takes a page's citation_pdf_url, resolved against the page", async () => {
        const context = deps({
            "https://example.org/": {
                body: `<meta name="citation_title" content="A paper">
                       <meta name="citation_pdf_url" content="/files/paper-2024.pdf">`
            }
        });
        const result = await lookup("https://example.org/a-paper", context);
        expect(result.pdfUrl).toBe("https://example.org/files/paper-2024.pdf");
        expect(result.pdfName).toBe("paper-2024.pdf");
    });

    it("keeps the page's PDF even when the DOI answers for the fields", async () => {
        const context = deps({
            "https://example.org/": {
                body: `<meta name="citation_doi" content="10.1038/nature12373">
                       <meta name="citation_pdf_url" content="https://example.org/x.pdf">`
            },
            "https://doi.org/": { body: "@article{real2013, title={The real record}}" }
        });
        const result = await lookup("https://example.org/a-paper", context);
        expect(result.pdfUrl).toBe("https://example.org/x.pdf");
    });

    it("offers nothing for a DOI or an ISBN", async () => {
        const context = deps({ "https://doi.org/": { body: "@article{k, title={T}}" } });
        expect((await lookup("10.1038/nature12373", context)).pdfUrl).toBeUndefined();
    });

    it("ignores a tag that is not an address it could fetch", async () => {
        const context = deps({
            "https://example.org/": {
                body: `<meta name="citation_title" content="A paper">
                       <meta name="citation_pdf_url" content="javascript:alert(1)">`
            }
        });
        expect((await lookup("https://example.org/a-paper", context)).pdfUrl).toBeUndefined();
    });
});

describe("downloadPdf", () => {
    const pdf = new TextEncoder().encode("%PDF-1.7\nnot really, but enough of one");

    function bytes(body: BodyInit, headers: Record<string, string> = {}) {
        const fetcher = (async () => new Response(body, { headers })) as unknown as typeof globalThis.fetch;
        return { fetch: fetcher, assertFetchable: async () => {} } satisfies LookupDeps;
    }

    it("returns the bytes when they are a PDF", async () => {
        const result = await downloadPdf("https://arxiv.org/pdf/1706.03762v5", bytes(pdf), 10_000);
        expect(result.contentType).toBe("application/pdf");
        expect(result.bytes.byteLength).toBe(pdf.byteLength);
    });

    /**
     * The one that matters. A sign-in page answers `200` with a perfectly good body, and storing it
     * as `attention.pdf` is a file that opens as a broken document some weeks later.
     */
    it("refuses a login page dressed as a PDF", async () => {
        const login = '<!doctype html><title>Sign in</title><meta name="citation_pdf_url" content="x">';
        await expect(downloadPdf("https://example.org/x.pdf", bytes(login), 10_000)).rejects.toThrow(/not a PDF/);
    });

    it("refuses one that says it is too large before reading any of it", async () => {
        const deps = bytes(pdf, { "content-length": "99000000" });
        await expect(downloadPdf("https://example.org/x.pdf", deps, 1_000_000)).rejects.toThrow(/more than this/);
    });

    it("stops reading one that lies about its size", async () => {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent += 1;
                controller.enqueue(new Uint8Array(1024));
                if (sent > 1000) {
                    controller.close();
                }
            }
        });
        await expect(downloadPdf("https://example.org/x.pdf", bytes(stream), 4096)).rejects.toThrow(/larger than/);
        // Not the whole megabyte: the read gives up a chunk after the bound rather than at the end.
        expect(sent).toBeLessThan(10);
    });
});

describe("the SSRF guard", () => {
    it("knows the private ranges", () => {
        for (const address of [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "169.254.169.254",
            "::1",
            "fd00::1"
        ]) {
            expect(isPrivate(address), address).toBe(true);
        }
        for (const address of ["93.184.216.34", "1.1.1.1", "2606:4700::1111"]) {
            expect(isPrivate(address), address).toBe(false);
        }
    });

    it("re-checks every redirect hop of a user-supplied URL", async () => {
        const checked: string[] = [];
        const { fetcher } = fakeFetch({
            "https://public.example/": { body: "", status: 302, headers: { location: "http://169.254.169.254/" } }
        });
        const context: LookupDeps = {
            fetch: fetcher,
            assertFetchable: async (url) => {
                checked.push(url);
                if (url.includes("169.254")) {
                    throw new Error("resolves to a private address, which this will not fetch");
                }
            }
        };
        await expect(lookup("https://public.example/paper", context)).rejects.toThrow(/private address/);
        expect(checked).toEqual(["https://public.example/paper", "http://169.254.169.254/"]);
    });
});

describe("searching by title", () => {
    /**
     * The gap this closes (ADR 0073): people remember a paper by its name, and every identifier this
     * plugin accepts is something nobody knows by heart.
     */
    const crossref = JSON.stringify({
        message: {
            items: [
                {
                    DOI: "10.5555/attention",
                    title: ["Attention Is All You Need"],
                    author: [
                        { family: "Vaswani" },
                        { family: "Shazeer" },
                        { family: "Parmar" },
                        { family: "Uszkoreit" }
                    ],
                    issued: { "date-parts": [[2017]] },
                    "container-title": ["NeurIPS"]
                }
            ]
        }
    });
    const esearch = JSON.stringify({ esearchresult: { idlist: ["31452104"] } });
    const esummary = JSON.stringify({
        result: {
            "31452104": {
                title: "Attention and the brain.",
                authors: [{ name: "Meier A" }, { name: "Okafor B" }],
                pubdate: "2019 Aug 20",
                source: "Nature Neuroscience",
                volume: "22",
                issue: "9",
                pages: "1400-1409",
                articleids: [{ idtype: "pubmed", value: "31452104" }]
            }
        }
    });

    const routes = {
        "https://api.crossref.org/works": { body: crossref },
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi": { body: esearch },
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi": { body: esummary }
    };

    it("asks Crossref and PubMed at once, and interleaves what they answer", async () => {
        const context = deps(routes);
        const found = await searchByTitle("attention is all you need", context);

        expect(found.map((hit) => hit.from)).toEqual(["crossref", "pubmed"]);
        expect(found[0]).toMatchObject({
            title: "Attention Is All You Need",
            year: "2017",
            venue: "NeurIPS",
            identifier: "10.5555/attention"
        });
        // Three names and a count, which is what a row has space for.
        expect(found[0]!.authors).toBe("Vaswani, Shazeer, Parmar and 1 more");
        // No DOI in that PubMed record, so the row carries the id the lookup can resolve.
        expect(found[1]).toMatchObject({ identifier: "pmid:31452104", year: "2019" });
    });

    it("still answers when one of the two is down", async () => {
        // A search box that goes blank because a server in Bethesda is down is worse than one that
        // finds fewer papers.
        const context = deps({ "https://api.crossref.org/works": { body: crossref } });
        const found = await searchByTitle("attention", context);
        expect(found).toHaveLength(1);
        expect(found[0]!.from).toBe("crossref");
    });

    it("does not go to the network for two characters", async () => {
        const context = deps(routes);
        expect(await searchByTitle("at", context)).toEqual([]);
        expect(context.calls).toEqual([]);
    });

    it("reads a PubMed id, and builds an entry out of the record", async () => {
        expect(identify("PMID: 31452104")).toEqual({ kind: "pmid", value: "31452104" });
        expect(identify("pmid:31452104")).toEqual({ kind: "pmid", value: "31452104" });

        const context = deps(routes);
        const result = await lookup("PMID:31452104", context);
        expect(result.from).toBe("pmid");
        const entry = parseBibtex(result.bibtex)[0]!;
        expect(entry.type).toBe("article");
        expect(entry.fields.title).toBe("Attention and the brain");
        // BibTeX's own separator, and the names arrive surname-first, which is what it wants.
        expect(entry.fields.author).toBe("Meier A and Okafor B");
        expect(entry.fields.year).toBe("2019");
        // An en-dash range, as BibTeX writes one.
        expect(entry.fields.pages).toBe("1400--1409");
    });
});
