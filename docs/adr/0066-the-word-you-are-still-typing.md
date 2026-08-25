# ADR 0066 — The word you are still typing

- **Status:** accepted
- **Date:** 2026-08-25
- **Amends:** [ADR 0061](0061-the-local-copy-is-a-database.md) — which took prefix matching away from
  the offline index to make the two agree; they agree again, in the other direction
- **Follows:** [ADR 0059](0059-search-is-a-question-a-container-answers.md)
- **Amended by:** [ADR 0067](0067-a-typo-is-a-word-typed-wrong.md) — the second attempt below, where
  every word became a prefix, is removed; trigram similarity against the title replaces it

## Context

The index is built and queried with the `simple` text search configuration, and that was the right
call for a corpus of mixed German and English: no stemming means no stemmer for the wrong language
mangling half the words. It has a consequence nobody wrote down, because it does not look like one
until you watch somebody use the box.

**`simple` matches whole tokens.** So `Quokka Weekly` is not found by `quokk`, or by `quok`, or by
`quo`. A seven-letter word has six keystrokes during which the correct answer is an empty list, and
then one where it is right. For the `/search` page that is tolerable — you type a query, then you read
the results. For a palette on a double-tap of Shift, whose entire purpose is _open that thing_, it is
the difference between a tool and a form: you cannot steer toward what you are looking for, because
nothing appears until you have already spelled it.

ADR 0061 hit this from the other side and answered it the other way. The desktop index had been SQLite
FTS5 with a trailing `*`, so `migra` found `migration` offline and nothing online — and rather than
give the platform prefixes, the offline index gave its own up, on the grounds that "agreeing is worth
more than the leniency". Agreeing _was_ worth more. It is still worth more; it just did not have to be
bought at that price.

## Options

### Which words get prefixed

**All of them, always.** Rejected as the default. `test` would answer with `testament` and `testing`
ranked among `test`, and a word somebody finished typing is a word they meant. It makes the box
better while you type and worse once you have stopped, and stopping is when you read the answer.

**The last one, when it is still being typed.** Chosen. The word after the last space is the one the
caret is in. A trailing space is the reader saying they are done with it, and the rest of the query is
handed to `websearch_to_tsquery` untouched — so quoted phrases, `or` and a leading `-` all keep
working, which matters because the empty search panel tells the reader they can use them.

The exclusions are all cases where prefixing would answer a different question than the one on screen:
a half-typed `-dra` would hide every draft, drawing and dragon _while the reader was still typing the
word_; a token inside an unbalanced quote belongs to a phrase; and a token containing a quote belongs
to one too, even when the quotes balance — `report "brown fox"` ends in `fox"`, and splitting it would
leave `report "brown` behind.

### Fuzziness

**Trigram similarity (`pg_trgm`) as a ranked fallback.** Not now. It is the real answer to a
_transposition_ — `documnet` — and it is available on both sides, which is the hard part usually. What
it costs is an extension in a migration, a second index, and a matching `CREATE EXTENSION` in the
desktop's PGlite bootstrap, which cannot be exercised from a test run here. It is a good next step and
it is written down as one rather than half-done.

**A second attempt, where every word is a prefix.** Chosen, because it covers the case that actually
comes up. `mail arch` finds nothing strictly — `mail` must match a whole token and the container is
called `Mailbox architecture` — and prefixing both finds it. It costs one extra query, and only on a
search that was going to return nothing anyway.

**Order is the decision, not an optimisation.** Strict first, relaxed only when strict found _nothing
at all_. Where the strict query has hits it is the whole answer, so the exact result of a word you
finished typing is never pushed down by a looser one. Where it has none, the alternative to the loose
answer is an empty list.

The fallback is **disqualified entirely** by a `"`, a `-` or an operator anywhere in the query.
Flattening a phrase or dropping an exclusion to turn an empty answer into a full one is answering a
different question — at the exact moment nobody would check, because they were looking at nothing.

## Decision

`parseSearchWords` in `@note/search-sql` splits a search box into `{ head, prefix, combine, relaxed }`.
The platform and the desktop both build their query from it:

```
strict   websearch_to_tsquery(head)  &&  to_tsquery(quote_literal(prefix) || ':*')
relaxed  to_tsquery('w1:*') && to_tsquery('w2:*') && …          -- only if strict was empty
```

**The split is shared; the SQL is not.** That is the rule `@note/search-sql` already states: what goes
in it is what would diverge _silently_. Which word gets prefixed is exactly that — two databases
disagreeing about it return different rows for the same box with nothing to see in either. The four
lines of SQL around it are written twice because the two sides bind parameters differently, and a
divergence there shows up as visibly wrong results.

**The tsquery that matched is what the snippet and the rank are built from.** A page found by the
relaxed attempt has to be highlighted by the relaxed query, or the `<mark>`s land on words the reader
never typed and the ordering is another query's.

## Consequences

**What this makes easy.** The palette fills in as you type, which is what it was for. `quok` finds the
quokka; `docum` finds documents; `mail arch` finds `Mailbox architecture`. The container panel and the
agent's `search_containers` get it too, because there is one search.

**What it costs.**

- **More rows for a short word.** `q` and `qu` answer with a page of things. The ranking carries it —
  `ts_rank_cd` and the title's `A` weighting were already there — but the first keystroke of a search
  is now a real query rather than an empty one.
- **One extra query on an empty search.** Only on empty, and an empty search is the cheapest one there
  is: nothing to rank, nothing to headline.
- **`ADR 0061`'s stated consequence is now false**, and the comment in `packages/desktop/src/store/`
  that carried it has been rewritten rather than left to rot. The two indexes agree again; what they
  agree on has changed.
- **Typos are still not forgiven.** `documnet` finds nothing, and that is the honest state of it —
  see the option above for what fixing it would take.
