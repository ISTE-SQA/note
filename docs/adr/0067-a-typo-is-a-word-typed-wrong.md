# ADR 0067 — A typo is a word typed wrong

- **Status:** superseded by [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-25
- **Amends:** [ADR 0066](0066-the-word-you-are-still-typing.md) — its second attempt, where every word
  became a prefix, is removed; this is what replaces it

## Context

[ADR 0066](0066-the-word-you-are-still-typing.md) did two things. It made the word the caret is in
match as a prefix, which is the reason a search box can be typed into at all under a `simple`
configuration. And it added a **second attempt** for a query that matched nothing: every word as a
prefix, so `mail arch` would find `Mailbox architecture`.

The second one is gone. It was rejected on the way it _feels_, which is the right way to judge it: a
query that finds nothing and then quietly finds things by loosening every word does not read as help.
It reads as the box ignoring what you typed. `test invoice` finding a `testing` and an `invoiced` is
not the search being generous, it is the search answering a question you did not ask — and it does it
precisely when you are least able to tell, because the alternative on screen was nothing.

That ADR also recorded what it was standing in for: **`pg_trgm`**, "the real answer to a
transposition", not done because it needs an extension in a migration and a matching one in the
desktop's PGlite bootstrap. Both of those turn out to be small. PGlite ships `pg_trgm` as a bundled
contrib module, and the extension is _trusted_ in Postgres 13 and later, so the owner of the database
can create it without being a superuser.

## Options

### What "fuzzy" should mean

**Loosen the query.** Rejected — see above, and see ADR 0066 for the version of it that shipped for a
day.

**Ask which titles look like what was typed.** Chosen. It is a different question from the text query
rather than a weaker version of it, and it is the question somebody with a typo is actually asking.
`word_similarity` over trigrams answers it, and answers it about the _string_, so it does not care
which word the mistake is in.

### `similarity` or `word_similarity`

`word_similarity(query, title)` — how well the query matches **some run of words inside** the title.
`similarity` compares whole strings, so a good match against a long title scores badly for the length
of the rest of it: `documnet` against `on the root level, create a new document with the text Hello
World` is **0.08** by `similarity` and **0.56** by `word_similarity`. The argument order is not
symmetric and is part of the decision: the query is the extent being looked for, the title is where it
is looked for.

### The threshold

**0.45**, chosen by measuring against ~8 800 indexed titles rather than by taste:

| typed         | best score | finds                                           |
| ------------- | ---------- | ----------------------------------------------- |
| `documnet`    | 0.56       | the documents                                   |
| `calender`    | 0.67       | `A calendar`, `Work calendar`                   |
| `quokak`      | 0.57       | `Quokka Weekly`                                 |
| `notificaton` | 0.75       | `sample_notification`                           |
| `xylophone`   | 0.20       | nothing — a real word that is not in the corpus |
| `zzzzqqqq`    | 0.14       | nothing                                         |

Dropping to 0.40 buys one more case — `attnetion`, a transposition in the _middle_ of a long word,
which destroys four trigrams at once and scores 0.43 — and costs a fifteenfold increase in what
`mailbnox` matches. Trigrams cannot see that kind of typo cheaply, and loosening the threshold to
pretend otherwise makes every other query worse. **It is a stated limit rather than a hidden one.**

Queries shorter than **four characters** are not corrected at all: at three characters a typo and a
prefix are the same string, and `hte` scores 0.50 against ten unrelated titles because three
characters is one trigram. There is nothing to gain either — a query that short is answered by the
prefix pass or by nothing.

### The title only

Not the body. A trigram index over every body in the instance is a large index over text nobody is
correcting the spelling of; the case this exists for is _I know what it is called and I typed it
wrong_, and that is a title. The consequence is worth stating because it is visible: a typo of a word
that appears only in a document's text finds nothing.

## Decision

**One extra pass, over the same rows, run only when the text query answered nothing at all.**

```
word_similarity(<what was typed>, sd.title) >= 0.45
order by word_similarity(...) desc, updated_at desc
```

- **The order is the decision, not an optimisation.** A correction is a guess about somebody's
  spelling and has no business displacing or diluting an answer. Where the text query has hits it is
  the whole answer and the second query is never run.
- **The same filters, the same ACL rounds, the same `deleted_at is null`.** It is one scan with two
  `where`s rather than two scans that have to be kept in step — so a correction cannot be a way back
  into the trash, or past a type filter, or around the guard.
- **A query holding a phrase, an exclusion or an operator is not corrected.** Trigrams do not read
  syntax: they would compare the characters of `report -draft` against a title, turning an exclusion
  into part of the thing being matched. Doing that only when the first answer was empty is doing it
  at the moment nobody is in a position to notice.
- **A corrected hit has no highlighted snippet.** Nothing in its body matched, so `ts_headline` would
  have nothing to mark and would hand back the head of the body dressed as a match — the same problem
  a wordless search has, and it gets the same answer: the opening of the text, plainly.

**Both databases, and the same numbers in both.** `@note/search-sql` owns the threshold, the minimum
length, the eligibility rule, the similarity expression _and_ the index definition — the last because
a `gin_trgm_ops` index and a `gist_trgm_ops` one answer the same query at very different speeds and
neither errors. The platform creates the extension in the hand-written head of `0000_init.sql`, which
has to be re-added whenever that baseline is regenerated; the desktop compiles it
into PGlite at construction, because PGlite takes its extensions there and a database opened without
one cannot gain it afterwards. The desktop's schema version is bumped, so a checkpoint written before
this is thrown away and rebuilt rather than raising on the first correction.

## Consequences

**What this makes easy.** `documnet` finds the documents, `calender` finds the calendar, `quokak`
finds the quokka — and it does it without changing what an exactly-typed query means, because nothing
happens until that query has come back empty.

**What it costs.**

- **A dependency that has to exist.** `create extension if not exists pg_trgm` is in the migration
  and is trusted from Postgres 13, but a deployment on something older, or whose role does not own the
  database, has to run that one statement as a superuser first. There is no way to make it optional
  without making the search that depends on it optional too, and a search that is sometimes fuzzy is
  worse than one that never is.
- **A GIN index over every title**, maintained on every rename. Titles are short and the index is
  small next to the `tsvector` one beside it.
- **Transpositions in the middle of long words are still missed.** `attnetion` scores 0.43. See the
  threshold above; this is the honest state of trigram matching and not a bug to be tuned away.
- **A test that asserted an empty answer may now get a near one.** The server's "drops a container
  from the index once it is in the trash" test searched for a nonce that other tests put in titles, so
  the correction found them. It asserts what it was always about — that the trashed row is not in the
  answer — rather than that the answer is empty.
