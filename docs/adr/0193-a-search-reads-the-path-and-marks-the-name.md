# 0193 — A search reads the path, and marks the name

- **Status:** superseded by [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-17
- **Follows:** [ADR 0061](0061-the-local-copy-is-a-database.md),
  [ADR 0064](0064-a-hit-row-says-what-the-reader-cannot-see.md)

## Context

Three reports about search, from using the palette, the start page and a container's search panel:

- **A name that matched was not marked.** Only the snippet had marks, because only the snippet came
  from `ts_headline`. The title and the path beside it were plain text, so a row found by its name
  looked like a row found by nothing.
- **Equally good matches were not ordered by recency.** The order after the name tier was
  `ts_rank_cd` and then the date. `ts_rank_cd` is a float and two values are almost never equal, so
  a page that said the word four times beat one that said it three times, however old it was.
- **A thing could not be found by where it is.** A document called "Note" in a folder called "Test"
  was not found by `test note`. People remember where they filed a thing as part of its name.

## Decision

1. **`search_document.path`** holds the names of a container's ancestors, root first. It is part of
   the stored vector at weight `C` (`searchVectorSql`). Migration `0007` adds and fills it and rebuilds
   the vector. The desktop copy does the same once on open, recorded in `meta` as `search_vector`.
2. **The path helps and does not decide** (`searchMatchSql`). A row matches when its own title and
   body match the whole query, or match at least one word of it while the path supplies the rest. So
   `test note` finds the note, and `test` alone finds the folder but not everything inside it.
3. **On the platform the path counts only in a tree the searcher owns.** The names of folders above
   something shared with you were not shared with you. Finding the thing by them would reveal what they
   are called. The desktop copy holds only what the server already showed its user, so it always uses
   the path.
4. **A new name tier**, between "the words are in the name" and "only the body matched": the name and
   the path together hold the query.
5. **The rank is rounded to a tenth before recency decides** (`rankOrderSql`). The rank ignores the
   path, because where a thing is filed says nothing about how well its text matched.
6. **A path is refreshed when it can have changed.** Each index writes its own row's path. Only when a
   container's title or path actually changed are the paths beneath it rewritten (`refreshPathsSql`
   with `descendants`). A mirror rewrites a room's unread count far more often than anybody renames the
   room.
7. **Rows mark the query's words in names and places.** `queryWords` (in `@note/ui/lib/snippet`) drops
   exclusions, operators and quotes, and `markWords` marks the rest, so the word still being typed
   lights up as the prefix it matched. Every hit row gets the query: the shell's own row and a plugin's
   `renderHit` (a new `query` prop, which the chat, mail and calendar rows use).

## Consequences

- A rename or a move of a large folder rewrites the path of every row beneath it, once, in the index
  job.
- A container shared with you is found by the folders above it only if you own that tree. Finding it
  by the part of the path inside the share would need the ACL walk per row, and is not done.
- The desktop copy's part of this reaches people with the next installer. Until then an installed app
  searching offline ranks the old way, and its schema is upgraded the first time the new one opens.
