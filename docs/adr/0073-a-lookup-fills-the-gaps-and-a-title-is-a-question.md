# 0073 — A lookup fills the gaps, and a title is a question

- **Status:** accepted
- **Date:** 2026-08-26
- **Related:** [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md), [0034](0034-three-questions-about-an-outbound-url.md)

## Context

Two complaints about the literature plugin. **A lookup replaced the record**: filling a half-typed source
from its DOI was a wholesale replace, throwing away every field somebody had typed — a page number, a
corrected author — with no undo and no word that it had happened. **There was no search by title**: the
import box took a DOI, arXiv id, ISBN, URL or BibTeX, and people remember a paper by its name.

## Options

- **Ask field by field** what to keep — the wrong shape for the moment: the person pasted a DOI and wants a
  citation, not a form.
- **A second box for titles** — one box, and what is put in it decides what happens.
- **Search first, then resolve** — a DOI is an answer, a title is a question; anything resolvable is
  resolved first.

## Decision

1. **What is already there wins; what is missing is filled in.** `mergeSource` in `src/lib/model.ts` is
   pure and reports `filled` and `kept`; the view merges and **names the disagreements in a toast** — a
   silent merge and a silent replace look identical from outside. Crossref is more often right about a
   journal's name than a person, but not about what this reader wrote, and the plugin cannot tell the two
   apart. **The citation key is kept**: changing it breaks every `\cite` somebody has written. The prose of
   a record is its own document and a lookup never touches it ([0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md)).
2. **A title search runs when the identifier lookup refuses**, and its hits replace the error: picking one
   puts its identifier in the box and takes the ordinary path. `searchByTitle` (`service/sources.ts`) asks
   **Crossref with `query.title`** and **PubMed with `[Title]`** in parallel, interleaved, deduplicated by
   title, bounded, no paging. Neither needs an API key. The query field matters more than the index:
   Crossref's `query.bibliographic` and PubMed's bare `term=` both answer a title with unrelated papers.
   One index failing is a shorter list, not a failed search.
3. `searchSources` is an RPC action, 🔵 in `docs/agent/operations.md`: it creates nothing and reaches two
   bibliographic indexes, not the web.
4. **`pmid:` is an identifier.** A PubMed hit often has no DOI, and an unresolvable candidate cannot be
   clicked; `lookup` assembles a BibTeX entry from `esummary` (PubMed has no BibTeX endpoint), carrying the
   DOI when the record names one.

## Consequences

- A source can be filled from its DOI without losing what was typed ten minutes earlier, and the reader is
  told where the publisher disagrees.
- Two more outbound hosts, `api.crossref.org` and `eutils.ncbi.nlm.nih.gov`, both through the service's
  `assertFetchable` guard ([0034](0034-three-questions-about-an-outbound-url.md)) and one request each per search.
- Not built: paging, filters, field selection. This is a picker, not a literature review.
