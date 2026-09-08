# ADR 0073 — A lookup fills the gaps, and a title is a question

- **Status:** accepted
- **Date:** 2026-08-26
- **Follows:** [ADR 0024](0024-the-prose-of-a-record-is-a-document-under-it.md) — the comment is ours, and a lookup
  was already forbidden from touching it. This extends the same rule to everything else somebody typed
- **Related:** [ADR 0034](0034-three-questions-about-an-outbound-url.md) — the guard every outbound
  request in this service goes through, including the two new ones

## Context

Two complaints about the literature plugin, from `PLAN.md` §13.2 item 17.

**A lookup replaced the record.** `onImported` was `source.value = { ...imported, commentId: … }` — a
wholesale replace with the comment carried across by hand. Filling a half-typed source in from its
DOI therefore threw away every field somebody had typed: a page number, a corrected author, a note.
There is no undo, and nothing said it had happened.

**There was no search by title.** The import box took a DOI, an arXiv id, an ISBN, a URL or BibTeX —
and people remember a paper by its name. Typing "attention is all you need" got back "that is not a
DOI, an arXiv id, an ISBN, a URL or a BibTeX entry".

## Options

### What a lookup may overwrite

**Everything (what it did).** Rejected: see above.

**Nothing that is already there.** Chosen. Crossref is right about a journal's name far more often
than a person is. It is _not_ more right about what this reader wrote down — and there is no way to
tell those two apart from inside the plugin. So: what is here wins, what is missing is filled in.

**Ask, field by field.** Rejected as the wrong shape for the moment it happens in: the person has just
pasted a DOI and is waiting for a citation, not for a form of twelve radio buttons. What they get
instead is the merge and **a sentence naming where the two disagreed** — which is the part that makes
the rule honest, because a silent merge and a silent replace look identical from outside.

The citation key is in the "already there" set and worth naming: it is what somebody types in a paper
they are writing, and changing it under them breaks every `\cite` they have.

### Where a title search goes

**A second box.** Rejected. One box, and what you put in it decides what happens — the box already
takes five kinds of thing.

**Search first, then resolve.** Rejected. A DOI is an answer; a title is a question. Anything that can
be resolved should be resolved, so the search runs **after** the lookup has refused, and a list of
candidates replaces the error where there is one.

### Which indexes

**Crossref**, which holds the DOI system's own metadata and covers everything published with a DOI,
and **PubMed**, which covers medicine — where an enormous amount is indexed and a good deal reaches
Crossref late. Neither needs an API key, which is why these two and not Scopus or Web of Science.
They are asked in parallel, interleaved so the first screen holds the best of both, and one failing
is one list shorter rather than a failed search.

**The query field matters more than the choice of index.** Crossref's recommendation for a citation
string is `query.bibliographic`, and for a title it is the wrong tool: measured on 2026-08-26,
"attention is all you need" through `query.bibliographic` answers with _Is Attention All You Need?_,
a valuation paper and an essay about CISOs, and through `query.title` with three records actually
called _Attention Is All You Need_. PubMed's bare `term=` is its everything-search and answered the
same query with a paper on neonatal encephalopathy and one on tomato leaf disease; `[Title]` fixes it.

### Resolving a hit that has no DOI

A PubMed record often has no DOI, and a candidate nobody can resolve is a row that cannot be clicked.
So `pmid:` joins the identifiers the box takes, and `fromPubmed` assembles a BibTeX entry from
`esummary` — PubMed has no BibTeX endpoint, and `efetch` answers with MEDLINE or its own XML, which is
the same work with more parsing. Where the record names a DOI the entry carries it, so the source can
be upgraded to the publisher's own record later by looking that one up.

## Decision

1. `mergeSource(current, currentTitle, imported, importedTitle)` in `model.ts`, pure: fills what is
   missing, keeps what is there, reports `filled` and `kept`. The view merges and names the
   disagreements in a toast.
2. `searchByTitle(query, deps, limit)` in the service: Crossref `query.title` and PubMed `[Title]`,
   in parallel, interleaved, deduplicated by title, bounded at `limit` with no paging.
3. `searchSources` is an RPC action (🔵 in `docs/agent/operations.md`): it creates nothing and reaches
   two bibliographic indexes rather than the web.
4. The import box runs the search when the lookup refuses, and draws the hits as a list; picking one
   puts its identifier in the box and takes the ordinary path.
5. `pmid:` is an identifier `identify` reads, and `lookup` resolves through `esummary`.

## Consequences

- A source can be filled in from its DOI without losing a page number typed ten minutes earlier, and
  the reader is told when the publisher disagrees with them.
- A paper can be found by name. Verified against the live indexes and in the browser on 2026-08-26:
  eight candidates with authors, year and venue, the right paper first.
- Two more outbound hosts — `api.crossref.org` and `eutils.ncbi.nlm.nih.gov` — both through the same
  `assertFetchable` guard as every other lookup, both bounded to one request per search.
- **Not built:** paging, filters and a "search these fields" control. This is a picker, not a
  literature review — the library's own search is what a bibliography is read through.
- The old error message named the identifiers and stopped. It now points at the search, which is the
  thing somebody in that position actually wants.
