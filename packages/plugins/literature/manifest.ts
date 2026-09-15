import type { PluginManifestInput } from "@note/protocol";

/**
 * Literature sources (`Note.md` §7.10): "optional file, link, DOI, BibTeX entry — roughly JabRef's
 * model", with `embed` rendering a compact citation.
 *
 * **Two types: a source, and a library to keep sources in.** This file used to argue against the
 * second one — a library is a directory, the platform already has a place to put things, and a
 * container only literature may live in would stop a source sitting next to the paper that cites it.
 * The first two are still true and the third turned out to be a false trade: `literature` is creatable
 * in a directory *and* in a library, so a source still goes anywhere. What a library adds is the thing
 * a directory cannot have — a view that knows every row is a citation, and can therefore search by
 * author, sort by year, count the entry types and hand the whole shelf back as one `.bib` file.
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
        },
        skipDuplicates: {
            type: "boolean",
            description:
                "Skips entries whose citation key or DOI is already a source in the parent, or earlier in the text."
        }
    }
} as const;

export const manifest = {
    id: "dev.note.literature",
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
            /**
             * A shelf: a container that holds nothing but sources, and knows it.
             *
             * That last clause is the whole of why it exists. A directory full of papers is a list of
             * titles, because a directory cannot assume anything about what is in it; a library can
             * assume every child is a citation, so it draws them as one — author and year, the venue,
             * the key — and can search by author, sort by year, count the entry types and export the
             * lot as BibTeX. None of that is available to a type that might be holding a spreadsheet.
             *
             * `contains: ["literature"]` is the promise the view is built on, and it is enforced by
             * the platform rather than by this plugin: a drop, a paste, a move or an agent that tries
             * to put something else here is refused by the same guard that refuses every other
             * misplacement (§2.3).
             */
            type: "literature-library",
            // Its text is the bibliography — every source on the shelf — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Library",
            icon: "library",
            creatableIn: ["directory"],
            contains: ["literature"],
            // It has a view of its own — the bibliography *is* the view — so the shell opens it
            // rather than merely expanding it, and the sources are still in the tree underneath.
            structural: false,
            // "See the reading list" is a link somebody wants to write.
            referencable: true,
            // Copying is shallow (`ContainerService.copy`), and an empty library named after a full
            // one helps nobody — the same reason a directory is not copyable.
            copyable: false,
            requiresConfiguration: false,
            // No `actions` here: the one this type has ("copy the whole thing as BibTeX") is the
            // browser's own — it reads the children and writes the clipboard — and manifest actions
            // are the ones the platform forwards to a *service* (ADR 0023). It is declared in
            // `index.ts` beside the source's own, which is where a client-side action lives.
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: { title: { type: "string", description: "What this collection is about." } }
                }
            }
        },
        {
            type: "literature",
            name: "Literature source",
            icon: "book-marked",
            // A directory, and now a library as well — which is not the contradiction the note above
            // this type used to warn about. That one was `["directory", "literature"]`: a source
            // declaring it goes inside a source, while sources declared they hold nothing but files.
            // Both halves of a placement have to agree, and these two do.
            creatableIn: ["directory", "literature-library"],
            // The PDF, the supplementary material, the scan of a page — and one `document`, which is
            // the comment (ADR 0024): what *we* think about this source, as a page that can hold an
            // embed, as opposed to BibTeX's `note` field, which goes out in the `.bib` file.
            contains: ["file", "document"],
            structural: false,
            // Its BibTeX is written by the service (ADR 0171), with the `toBibtex` the page uses.
            exports: [{ from: "service", mimeType: "application/x-bibtex" }],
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
                    /** Downloads from a publisher nobody configured, through ADR 0034's guard. Always asks. */
                    risk: "confirm",
                    name: "Fetch the PDF",
                    icon: "file-down",
                    description: "Downloads the paper from arXiv, or from the page this record links to."
                }
            ],
            capabilities: [
                {
                    name: "literature.fromBibtex",
                    /** Creates records from BibTeX the caller already had. Reaches nothing outside. */
                    risk: "write",
                    description: "Creates one literature container per BibTeX entry and answers with their ids.",
                    argsSchema: bibtexArgs
                }
            ],
            /*
             * The fields of a record, flat — which is how a model answers and *not* how this plugin
             * stores them. `readSource` reads both shapes for that reason; see the note there.
             *
             * `journal`, `booktitle`, `publisher` and `pages` were added on 2026-08-24 because the
             * assistant, given a CVPR paper, wrote "The record type has no dedicated venue field, so
             * CVPR is noted in the abstract" — a fair conclusion from a schema that offers a DOI and
             * no place to say where a thing was published. They are `knownFields`; the form has drawn
             * a box for each of them all along.
             */
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: {
                        title: { type: "string" },
                        entryType: { type: "string", description: "article, book, inproceedings, … Defaults to misc." },
                        author: { type: "string", description: "Every author, in one string, separated by ' and '." },
                        year: { type: "string" },
                        journal: { type: "string" },
                        booktitle: { type: "string", description: "The proceedings or collection it appeared in." },
                        publisher: { type: "string" },
                        pages: { type: "string" },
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
                        journal: { type: "string" },
                        booktitle: { type: "string" },
                        publisher: { type: "string" },
                        pages: { type: "string" },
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
