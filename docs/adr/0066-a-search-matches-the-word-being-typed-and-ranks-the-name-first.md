# 0066 — A search matches the word being typed, forgives a misspelt name, and ranks the name first

- **Status:** accepted
- **Date:** 2026-08-25
- **Revised:** 2026-09-17
- **Absorbs:** 0067, 0156, 0193
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)

## Context

The index is built and queried with the **`simple`** configuration: the corpus is mixed German and
English, and a stemmer for the wrong language mangles more than it helps. `simple` matches **whole
tokens**, so `quok` does not find `Quokka Weekly`, `documnet` finds nothing, and `meeting-notes.md` is
one token that `notes` never matches.

Two Postgres databases answer the same question: the platform's, behind the ACL join, and the desktop
app's PGlite copy ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)). `tsvector`, `websearch_to_tsquery`, `ts_headline` and `ts_rank_cd`
are core, so offline ranking can be identical rather than approximate — for exactly as long as both
sides spell the query the same way.

The palette (double Shift, `Mod+K`) is used to _open that thing by its name_. Before this record, a
body that said the word three times outranked the file called exactly that, equally good matches were
ordered by float noise rather than recency, and a thing could not be found by the folder it was filed in.

## Decision

**`@note/search-sql` owns everything two databases could disagree about silently** — the configuration,
weights, headline options, the word split, the tiers, the thresholds, the index definitions. The queries
themselves are written twice: the server scans in rounds because the ACL removes rows after ranking,
the desktop has one user and asks once. A divergence in the SQL around the fragments shows up as
visibly wrong results; one in the fragments would not.

### 1. The word the caret is in is a prefix

`parseSearchWords` splits the box into `{ head, prefix, combine }`. The **last word** is matched as
`<prefix>:*`; everything before it goes to `websearch_to_tsquery` untouched, so phrases, `or` and a
leading `-` keep working. It is not prefixed when it starts with `-` (a half-typed `-dra` would hide
every draft and drawing), when the quotes are unbalanced or it contains a quote (it belongs to a
phrase — `report "brown fox"` ends in `fox"`), or when it is an operator. A trailing `or` sets
`combine: "or"` rather than being glued on with `&&`.

**Only the last word.** Prefixing every word turns each finished word into a guess — `test` answering
`testament` — and a second "relaxed" pass that prefixed everything when the strict one was empty
shipped for a day and was removed: `test invoice` finding `testing` and `invoiced` reads as the box
ignoring what you typed. Input arrives trimmed from every caller, so there is no trailing-space rule.

**The tsquery that matched builds the snippet and the rank**, or the `<mark>`s land on words nobody
typed.

### 2. A misspelt name is corrected, only when nothing matched

**One extra pass, over the same rows, only when the text query answered nothing at all:**

```
word_similarity(<what was typed>, sd.title) >= 0.45
order by word_similarity(...) desc, updated_at desc
```

- **Order is the decision.** A correction is a guess and must never displace or dilute an answer.
- **Same filters, same ACL rounds, same `deleted_at is null`** — one scan with two `where`s, so a
  correction cannot reach into the trash or past a type filter.
- **Not for a query under four characters** (`fuzzyMinLength`: at three a typo and a prefix are the same
  string, one trigram), **nor one holding a phrase, a `-` or an operator** (`fuzzyCandidate`: trigrams
  would read `report -draft` as characters, at the moment nobody would notice).
- **Title only.** A trigram index over every body is large and the case is _I know what it is called
  and typed it wrong_. A typo of a word only in the body finds nothing.
- **A corrected hit has no highlighted snippet** — nothing in its body matched, so it shows the opening
  of the text plainly.
- **`word_similarity(query, title)`, in that order**, not `similarity`: whole-string similarity punishes
  long titles (`documnet` against a long title: 0.08 vs 0.56).
- **0.45 was measured** against ~8 800 titles: `documnet` 0.56, `calender` 0.67, `quokak` 0.57,
  `xylophone` (not in the corpus) 0.20. 0.40 would catch `attnetion` (0.43, a mid-word transposition)
  at fifteen times the matches for `mailbnox`. **A stated limit, not a bug to be tuned away.**

`pg_trgm` is created in the hand-written head of `packages/server/drizzle/0000_init.sql` — **re-add it
whenever that baseline is regenerated** — and compiled into PGlite at construction
(`packages/desktop/src/store/database-engine.ts`), because PGlite cannot gain an extension afterwards.
The index is `gin_trgm_ops` (`fuzzyIndexSql`): a `gist_trgm_ops` index answers the same query far slower
and neither errors.

### 3. A name match is a tier, not a weight

The vector weights title `A`, body `B`, path `C` (`searchVectorSql`). Weights alone never made the name
win: `ts_rank_cd` scores a title hit 1.0 and each body mention 0.4, and mentions add up. So **order by
`nameTierSql` first**, on server and desktop, before the scan's `limit`:

| tier | the name…                                                         |
| ---- | ----------------------------------------------------------------- |
| 0    | equals the query, ignoring case and a file extension of 1–8 chars |
| 1    | starts with it                                                    |
| 2    | contains it, as characters or as its words                        |
| 3    | and the path together hold the query, the name at least one word  |
| 4    | — only the body matched                                           |

**A name also matches as a run of characters** (`title ilike '%q%'`, OR-ed with the text query) for a
query of at least three characters with no phrase, exclusion or operator (`nameContainsPattern`); a
hyphen inside a word is a file name and is allowed. That is how `notes` finds `meeting-notes.md`.

**Within a tier, the rank is rounded to a tenth and then recency decides** (`rankOrderSql`). Unrounded,
four mentions beat three however old the page. The rank ignores the path.

### 4. The path helps and does not decide

`search_document.path` holds the ancestors' names, root first, at weight `C` (migration
`0007_search_path.sql`; the desktop fills it once on open, recorded in `meta` as `search_vector`).
**A row matches when its own title and body match the whole query, or match at least one word while the
path supplies the rest** (`searchMatchSql`). So `test note` finds a note in a folder called Test, and
`test` alone finds the folder, not everything inside it.

**On the platform the path counts only in a tree the searcher owns.** The names of folders above
something shared with you were not shared with you, and finding the thing by them would reveal them. The
desktop copy holds only what the server already showed its user, so it always uses the path.

**Paths are refreshed only when they can have changed.** Each index writes its own row's path; only
when a container's title or path actually changed are the paths beneath it rewritten (`refreshPathsSql`
with `descendants`). A mirror rewrites a room's unread count far more often than anybody renames it.

### 5. Rows mark the words in names and places

`queryWords` (in `@note/ui/lib/snippet`) drops exclusions, operators and quotes, and `markWords` marks
the rest in the title and location, so the word still being typed lights up as the prefix it matched.
Every row gets the query — the shell's own and a plugin's `renderHit`, through a `query` prop (the
chat, mail and calendar rows use it).

## Consequences

- The palette fills in as you type; `quok` finds the quokka, `calender` the calendar, `notes` the
  markdown file, `test note` the note in Test. The container panel and the agent's `search_containers`
  get it too, because there is one search.
- `q` and `qu` answer with a page of things; the tiers carry it.
- **`pg_trgm` has to exist.** It is trusted from Postgres 13, so the database owner can create it; an
  older server, or a role that does not own the database, needs a superuser to run that one statement.
  A search that is sometimes fuzzy would be worse than one that never is, so it is not optional.
- A GIN trigram index over every title, maintained on rename. Small next to the `tsvector` one.
- The `ilike` makes the planner scan `search_document` rather than use the GIN index alone: about 24 ms
  for `arch` over 55 000 rows on the dev instance. A row matched only by characters in its name reports
  `rank` 0; nothing sorts on it.
- A rename or move of a large folder rewrites every path beneath it, once, in the index job.
- A container shared with you is found by the folders above it only if you own that tree; honouring the
  part of the path inside the share would need an ACL walk per row, and is not done.
- A test asserting an empty answer may now get a correction; assert what the test is about instead.
- The desktop's index changes reach people with the next installer; its schema version is bumped so an
  old checkpoint is rebuilt rather than raising.

## History

- 2026-08-25 — The last word is a prefix; a relaxed all-prefix second attempt when strict found nothing
  (was ADR 0066).
- 2026-08-25 — The relaxed attempt removed; trigram correction of titles replaces it (was ADR 0067).
- 2026-09-13 — Name tiers order before `ts_rank_cd`; a name matches by `ilike` (was ADR 0156).
- 2026-09-17 — The path is indexed at weight `C` and helps match; a name+path tier; rank rounded to a
  tenth before recency; rows mark the query in names and paths (was ADR 0193).
- (undated in the records) — The "a trailing space finishes the word" rule was dropped: input is
  trimmed by every caller, so it could never fire; a trailing `or` became `combine`.
