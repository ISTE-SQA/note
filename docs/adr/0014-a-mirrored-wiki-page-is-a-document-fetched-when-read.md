# 0014 — A mirrored wiki page is a document, listed by the pass and fetched when somebody reads it

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-09-21
- **Absorbs:** 0199
- **Related:** [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md), [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0115](0115-a-count-can-say-all-and-there-is-one-number-box.md)

## Context

`Note.md` §7.8 mirrors a MediaWiki site into the tree: a page is "rendered like a document (slightly
different layout)", exists "so copy-paste into documents works", and is there "for agent access". The
mirror is one-way; the wiki is where pages are written.

The first build stored **raw wikitext** in a container declaring `crdt: { schema: "document@1" }`, and
drew it with a renderer of its own. `document@1` is a contract about the content: `DocumentProjection`
splits the text at markdown headings into sections ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)), the same projection feeds search
and the agent, and `ContentWriter` writes nothing else ([0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)). Wikitext there broke all of it
— `# Collect` is a list item in wikitext and a heading in markdown, so a page's "sections" were the items
of a numbered list, and the index held `'''` and `{|`.

The first build was also eager: its first pass fetched the text of every page in the window and every
picture those pages embedded — on a wiki not yet mirrored, "every page whose revision moved" is every
page there is. And once it was made lazy, freshness was left to a five-minute sweep, so a page edited a
minute ago opened at the old revision, however often it was reopened.

## Decision

### 1. The mirror translates, once per revision

`service/wikitext.ts` parses the wikitext and `service/markdown.ts` serialises it as markdown, in the
service. What is stored is markdown, so sections, search, the agent, embeds and the clipboard treat a
wiki page like any document. The browser renders it with `renderBlocks` from `@note/editor-document` and
that package's stylesheet (`WikiBody.vue`). Two things stay the plugin's own:

- **Tables** are written as pipe rows and drawn by the plugin. The dialect has no table node — a table
  is a `table@1` container — and a read-only mirror may not create containers on a reader's behalf.
  Copying one into a document still makes a real table.
- **`[[Links]]` point at the page on the wiki**, since the target may not be mirrored and resolving
  later would rewrite every page mentioning it. The view maps the URL back to a title and opens the
  container when there is one: truthful when copied out, local when clicked in.

**A `[[File:…]]` is mirrored as a `file` container and embedded**, because a plugin page may not fetch
from another origin (`connect-src 'self'`). It lives in the site's `Media` drawer (`mediawiki-media`,
"Wiki files"), not under the page: a wiki upload has its own `File:` page and any number of articles
embed it, so filing it under whichever article came first would mirror one diagram twice.

The wikitext is not kept: it is one request away on the wiki, and a second copy in a second format is a
second thing to keep in step. Each page records the converter that wrote it (`format`, `PAGE_FORMAT` in
`src/lib/config.ts`).

**Categories** are filing, not prose: a page's `[[Category:X]]` goes to its config. The largest
`categories` (default 100; 0 is none, All is every one) also become folders under a `Categories` drawer
— `mediawiki-category`, holding **links** to the pages filed there (a page has one parent and many
categories; the category graph has diamonds and cycles, which links can hold and a tree cannot). A
category's own `Category:` page description is kept in its config and drawn above the members. A folder
is re-read only when the listing reports a changed member count.

### 2. The pass lists; reading fetches

**The listing pass** (every `MEDIAWIKI_POLL_MS`, five minutes) enumerates the window — `generator=
allpages` over ids and revision ids, **sorted by last edit** — and writes a row per page with no text.
`pages` (default 200, or All) is the most recently edited that many. Before this, `allpages`
enumerated alphabetically, so `pages: 200` meant "everything up to Barometer". The pass walks at most
`MAX_SCAN` (5000) titles whatever the setting. It is still the only thing that creates, renames and
re-files rows, and the update check for pages nobody has open, narrowed to pages that have text.

**A page's text is fetched for one of three reasons, never a fourth:** somebody opened it; it is already
mirrored and moved; or somebody asked for all of it — "Fetch every page's text" or "Fetch everything,
with files" on the site, paced a second apart as a `BulkJobs` job ([0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)). A page fetched on
open brings the pictures it embeds and none of its links: its links are other rows.

`filesAt` is a second mark beside `revisionId`: "all the text" and "the files too" are separate
requests, so a page can be current in text and behind in pictures.

### 3. Opening a page asks the wiki about that page

`WikiMirror.loadPage` asks `WikiSource.pageStubs([title])` — `prop=revisions|info`, `rvprop=ids|
timestamp`, a few hundred bytes — reconciles the row through the same `ensureRow` the pass uses, and
fetches only when the stored text is behind, its pictures were never mirrored, or it was written by an
older converter. `PageView` calls it on **every** open.

- **The stored page is never taken away to find out whether it is current.** Stored text renders at
  once; the check runs behind it. "Fetching this page from the wiki…" shows only when there is nothing
  else to show, and a failed check logs and leaves the reader reading.
- **New text appears without anybody pressing anything**: the mirror writes the page's CRDT and the
  view is subscribed.
- **Identity is left to the pass.** A title the wiki no longer has, a title now on a different page id,
  a page turned `#REDIRECT` — the open leaves the row alone.

Rejected: shortening the pass interval (five thousand titles every thirty seconds to serve one open
page) and fetching the wikitext on every open (kilobytes per open, most of which change nothing).

## Consequences

- A wiki page's sections are its sections, search indexes prose, and a picture can be dragged into a
  document. The renderer is about 90 lines, and a change to how headings render changes both places.
- **What does not survive the crossing:** cell spans (a spanned cell becomes itself plus empty cells),
  definition lists (a bullet with a bold term), and table captions (an italic line above).
- Adding a forty-thousand-page wiki is a listing and nothing else. **The agent cannot read a page nobody
  has opened**; a site that should be answerable needs "Fetch every page's text" run once, and nothing
  prompts for it. Upstream search ([0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)) reaches what is not here, when enabled.
- A page without text is findable by title only, until somebody opens it.
- One small request per page open, paid by the reader. An unchanged page writes nothing; a document
  embedding ten wiki pages checks ten, queued on the site's chain. A page nobody opens is as fresh as the
  pass's window.
- A page outside the recency window stops being update-checked until it is edited again. Past `MAX_SCAN`
  the window is drawn from the first 5000 titles; a wiki that large wants `list=recentchanges` layered on
  top, as `service/mediawiki.ts` says.
- To store wikitext again, the page type would have to drop `document@1`, and with it sections, the
  server-side projection and the platform's ability to write the container.

## History

- 2026-08-13 — Wikitext translated to markdown at mirror time; tables as pipe rows; files under `Media`;
  categories to config (was ADR 0014).
- 2026-08-15 — The wiki mirror made lazy: the pass lists by recency, text fetched on open, on change or
  by an explicit bulk action; `filesAt` (from ADR 0023).
- 2026-09-21 — Opening a page checks that page upstream, and refetches when it was written by an older
  converter — a format change no longer needs a manual re-mirror (was ADR 0199).
- (undated in the records) — Categories also mirrored as folders of links under a `Categories` drawer,
  with their description pages.
