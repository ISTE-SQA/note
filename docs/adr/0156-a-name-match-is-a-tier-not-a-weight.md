# 0156 — A name match is a tier, not a weight

- **Status:** superseded by [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-13
- **Follows:** [ADR 0061](0061-the-local-copy-is-a-database.md) — both databases rank identically;
  [ADR 0067](0067-a-typo-is-a-word-typed-wrong.md) — the spelling fallback

## Context

The palette (double Shift, `Mod+K`) is used to open a thing by its name. It showed content hits
above name hits. On the dev instance, `architecture` put a PDF that cites the word first and the page
named "Architecture notes" fourth.

The stored `tsvector` weights the title `A` and the body `B`, and the comment on it said a name match
ranks higher. The ordering did not make that true. `ts_rank_cd` gives an `A` hit 1.0 and every `B`
mention 0.4, and the mentions add up, so a body that says the word three times (1.2) beat the file
called exactly that (1.0). An exact name, a name prefix and a word somewhere in the name all scored
1.0, with recency breaking the tie.

A second problem: `simple` keeps `meeting-notes.md` as one token, so `notes` did not find that file.

## Decision

1. **Order by a name tier first, then by `ts_rank_cd`.** `nameTierSql` in `@note/search-sql`:
   - 0: the name equals the query, ignoring case and a file extension;
   - 1: the name starts with it;
   - 2: the query is in the name, as characters or as its words;
   - 3: only the body matched.

   The server and the desktop index both use it, applied before the scan's `limit`.

2. **A name also matches as a run of characters** (`title ilike '%query%'`, OR-ed with the text query)
   when the query is at least three characters long and holds no phrase, exclusion or operator
   (`nameContainsPattern`). The trigram index on `title` already exists for the spelling fallback.
3. The spelling fallback is unchanged: it still runs only when the strict pass matched nothing.

## Consequences

- A body hit never outranks a name hit, however often it mentions the word. Among name hits of one
  tier, and among body hits, `ts_rank_cd` still decides.
- The `ilike` makes the planner scan `search_document` instead of using the GIN index alone: about
  24 ms for `arch` over 55 000 rows on the dev instance.
- `hitRows` reports `rank` 0 for a row that matched only by characters in its name; nothing sorts on
  that field.
