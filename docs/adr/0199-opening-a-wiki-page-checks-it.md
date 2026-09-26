# 0199 — Opening a wiki page asks the wiki about that page

- **Status:** superseded by [0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21

## Context

ADR 0023 made the MediaWiki mirror lazy: a listing pass enumerates the window's pages, ids and
revision ids and no text, and a page's text arrives when somebody opens it. The freshness half of it
was left entirely to that pass, and `PageView` said so in as many words — "what this deliberately
does _not_ do is ask the wiki whether the revision moved — that is the listing pass's job, on its own
timer, for the whole site at once".

What that produced, in the hands of somebody reading a wiki they also edit:

- `config.latestRevisionId` is written by the pass, so it is up to five minutes old
  (`MEDIAWIKI_POLL_MS`, 300 s). Opening a page compared `revisionId` to _that_ and concluded the page
  was current, so a page edited a minute ago opened at the old revision;
- opening it again did not help, because the second open asked the same stale config the same
  question and the browser never went near the wiki;
- the button beside the title — "Check for changes now" — runs the **site's** listing pass, which is
  an `allpages` walk of up to five thousand titles, to answer a question about one page. It works,
  and it is the wrong shape of effort, and a reader should not have to know it exists;
- nothing on the screen distinguished "this is the current revision" from "this was the current
  revision at the last sweep", so the stale page looked exactly like a correct one.

The wiki is where these pages are written (§7.8, and the mirror is one-way): the interesting moment
for a reader is precisely the one after somebody has edited a page, and that is the moment the mirror
was least likely to be right.

## Options

**Leave it to the pass, and shorten the interval.** One knob, no new code. It is also the wrong
currency: five thousand titles every thirty seconds for every connected site, to serve the one page
somebody has open. The comment on `pollMs` already says why the check is affordable — "the check is
cheap only because it is not constant".

**Fetch the page's wikitext on every open.** One request, always, and no new source method: compare
the revision that comes back with the stored one and write only when it moved. Rejected for what it
costs where it is spent — a page is kilobytes to tens of kilobytes of wikitext, most opens change
nothing, and it throws the mirror's own distinction between listing and reading away on the busiest
path there is.

**Ask the wiki what this one page is at, then fetch only if it moved.** `prop=revisions|info` with
`rvprop=ids|timestamp` for a single title: a few hundred bytes, whatever the page weighs. It is
`listPages` over a window of one, in the same currency the mirror has always compared in.

## Decision

**Opening a page checks that page.** `WikiSource` gains `pageStubs(titles)` — the update check, for
named pages rather than a namespace — and `WikiMirror.loadPage` asks it before deciding anything:
reconcile the row with the answer through the same `ensureRow` the listing pass uses, then fetch only
if the stored text is behind, the pictures were never mirrored, or the markdown was written by an
older converter. `PageView` calls it on every open rather than only when the row looks empty.

Three things follow from it, and each is a decision of its own:

- **The stored page is never taken away to find out whether it is current.** The text that is already
  mirrored renders immediately; the check runs behind it and spins the button beside the title.
  "Fetching this page from the wiki…" is shown only when there is nothing else to show, and so is a
  failure — a check that cannot reach the wiki logs and leaves the reader reading.
- **The new text appears without anybody pressing anything.** The mirror writes the page's CRDT and
  the view is already subscribed to it (it has been since the mirror could rewrite a page at all), so
  the words change under the reader.
- **What the check may not decide is left to the pass.** A title the wiki no longer has, a title that
  now belongs to a different page id, and a page that has become a `#REDIRECT` are all reconciliations
  about _identity_, which the listing pass owns; the open leaves the row alone.

The listing pass is unchanged. It is still what notices edits to the pages nobody is looking at, and
still the only thing that creates, renames and re-files rows.

## Consequences

**Easy.** The page in front of somebody is the wiki's current page, which is what a mirror of a wiki
is for. The five-minute window stops being a thing a reader can see. "Check for changes now" goes back
to meaning what it says — re-list the site — instead of being the only way to refresh one page.

**The cost is one small request per page open**, paid by the person who opened the page, at the moment
they asked. A page that has not moved is answered with a revision id and writes nothing: `ensureRow`
compares before it writes, so an open of an unchanged page still costs the tree nothing. Worth stating
plainly where it multiplies: a document embedding ten wiki pages checks ten pages when it opens, and
they queue behind one another on the site's serialisation chain rather than arriving as a burst.

**A page nobody opens is exactly as fresh as it was** — the pass's window, on the pass's timer. This
buys freshness where somebody is looking, and nowhere else.

**To reverse it**, `loadPage` drops the `checkPage` call and goes back to reading `config`; nothing
else changes, because the check adds a question and no new state. `pageStubs` would stay useful to
anything that wants an update check over named pages.
