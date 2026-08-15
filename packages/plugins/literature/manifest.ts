import type { PluginManifestInput } from "@note/protocol";

/**
 * Literature sources (`Note.md` §7.10): "optional file, link, DOI, BibTeX entry — roughly JabRef's
 * model", with `embed` rendering a compact citation.
 *
 * One container type. There is no "library" type above it because a library is a **directory** —
 * this platform already has a place to put things, and a second one that only literature may live in
 * would mean a source cannot sit next to the paper that cites it.
 *
 * A source **contains files**: the PDF is a `file` container under it, which is what makes it
 * searchable (the platform extracts PDF text since M4), previewable and safe/unsafe-flagged without
 * this plugin knowing anything about PDFs.
 */
export const bibtexArgs = {
    type: "object",
    required: ["bibtex"],
    properties: {
        bibtex: { type: "string", description: "One or more BibTeX entries." },
        parentId: { type: "string", description: "Where to put them. Defaults to the calling container." },
        skipFirst: {
            type: "boolean",
            description: "Ignores the first entry — for a caller that has already applied it to itself."
        }
    }
} as const;

export const manifest = {
    id: "dev.note.literature",
    version: "0.1.0",
    name: "Literature",
    description: "Papers, books and reports as containers, with BibTeX in and out and a citation embed.",
    icon: "book-marked",
    backend: {
        // Overridden at build time by LITERATURE_SERVICE_URL; this is where `npm run dev` puts it.
        // The service exists for one reason: `doi.org`, arXiv and Open Library are foreign origins,
        // and plugin code in the browser is held to `connect-src 'self'` (D4). It watches nothing,
        // so it asks for no events.
        baseUrl: process.env.LITERATURE_SERVICE_URL ?? "http://127.0.0.1:4314",
        events: []
    },
    triggers: [],
    containerTypes: [
        {
            type: "literature",
            name: "Literature source",
            icon: "book-marked",
            // A directory, and only a directory. This used to say `["directory", "literature"]`,
            // which contradicted the line below: a source declared it goes inside a source, and
            // sources declared they hold nothing but files. Both halves have to agree, so the
            // placement was refused anyway — but the two ends of one rule disagreeing in writing is
            // how a reader (and a client with no registry loaded) concludes that a paper inside a
            // paper is a thing this plugin meant.
            creatableIn: ["directory"],
            // The PDF, the supplementary material, the scan of a page — and one `document`, which is
            // the comment (ADR 0024): what *we* think about this source, as a page that can hold an
            // embed, as opposed to BibTeX's `note` field, which goes out in the `.bib` file.
            contains: ["file", "document"],
            structural: false,
            // Cited from the document that is about it — this is the type referencing exists for.
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            // An import fetches the paper as it goes (`attachPdf`). This is the same thing for a
            // source that arrived some other way — typed in, seeded, imported before this existed —
            // and it works out where to look from the record's own `eprint` or `url`.
            actions: [
                {
                    id: "fetchPdf",
                    name: "Fetch the PDF",
                    icon: "file-down",
                    description: "Downloads the paper from arXiv, or from the page this record links to."
                }
            ],
            capabilities: [
                {
                    name: "literature.fromBibtex",
                    description: "Creates one literature container per BibTeX entry and answers with their ids.",
                    argsSchema: bibtexArgs
                }
            ],
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: {
                        title: { type: "string" },
                        entryType: { type: "string" },
                        author: { type: "string" },
                        year: { type: "string" },
                        doi: { type: "string" },
                        url: { type: "string" },
                        abstract: { type: "string" }
                    }
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        entryType: { type: "string" },
                        author: { type: "string" },
                        year: { type: "string" },
                        doi: { type: "string" },
                        url: { type: "string" },
                        abstract: { type: "string" },
                        note: { type: "string" }
                    }
                }
            }
        }
    ]
} satisfies PluginManifestInput;
