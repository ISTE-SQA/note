# Proposal — search where you are

- **Status:** built (2026-09-03) — [ADR 0113](../adr/0059-ctrl-f-asks-the-open-container-a-list-of-questions.md) records
  what was decided, and three things below changed on the way in: `CSS.highlights` has no `<mark>`
  fallback, a mail drawn as its original HTML is not searched in, and a document names a second scope
  for the blocks on it (phase 5) while the palette deliberately still takes none.
- **Date:** 2026-09-03
- **Follows:** [ADR 0059](../adr/0059-ctrl-f-asks-the-open-container-a-list-of-questions.md) (the seam),
  [ADR 0062](../adr/0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) (the upstream half),
  [ADR 0064](../adr/0059-ctrl-f-asks-the-open-container-a-list-of-questions.md) (what a row is for),
  [ADR 0088](../adr/0059-ctrl-f-asks-the-open-container-a-list-of-questions.md) (a hit carries the words)
- **Opens:** an ADR for the scope list, at 0113

## What was asked for

> Improve the search for stuff like mail, RocketChat, wiki. When already in a page, the search should
> also search **there**, with more concrete finds — not just the document itself. For mail and RC this
> should be contextual: for mail the currently opened mail, for RC prefer finds in the currently
> opened chat before messages in other chats.

Refined over the review that followed, and the refinement is the design:

> There is an interface where the search asks **which containers** it should be done in. Those searches
> are then handled separately — still with the plugin-based one, the platform one, and potentially the
> integrated upstream one (non-synced RC messages and mails). The extra finds add, but in the same
> list. The highlighting is plugin-contributed, the way `reveal` already is.

## What happens today

Press `Ctrl+F` in each of the three and this is the answer, exactly:

- **A wiki page** (`mediawiki/src/index.ts`, `mediawiki-page`). The type has `searchUpstream` and no
  `search`, so the platform answers, scoped to the page and everything beneath it — which is the page.
  One row: _this page matched_, once, with a `ts_headline` snippet from wherever in the body Postgres
  chose. Then the wiki itself is asked, live, and answers about every other page. The panel is good at
  the whole wiki and useless about the page the reader is standing on.
- **A mail account.** The index over the account's subtree, ranked by `ts_rank_cd`. The mail open in
  the reading pane is one row among four thousand, wherever its rank puts it, and the five occurrences
  inside its body are that one row.
- **A Rocket.Chat server.** The same, over messages. `#backlog` being on screen has no bearing on the
  order. The only thing in the product that knows which room is open is a **row** — `ChatHitRow` reads
  `ctx.view.ref("selected")` — and it spends that knowledge on shortening a breadcrumb.

And the machinery underneath, because the proposal is mostly a generalisation of it
(`state/container-search.ts`):

```ts
if (!(await fromPlugin(mine, request))) {
  await fromPlatform(mine, request);
  if (!more) await fromUpstream(mine, request);
}
```

One container — the panel's own — searched by **one** of three sources, chosen by whether the mounted
instance's type implements `search`. A type that does replaces the index outright, and with it the
type and date filters (`canFilter`) and the upstream half, which lives in the `else`.

## What is missing

**The panel searches one container and cannot be told otherwise.** Everything the reader knows about
where they are — the open room, the open mail — is invisible to it. The one place that knowledge
exists is a row, using it to shorten a breadcrumb.

**A type cannot say "the index answers this part and I answer that part".** `search` is all-or-nothing
over the single container, which is why none of the three mirrors implements it: each would have to
give up the index, the filters and its own upstream half to add five in-body hits. `Ctrl+F` in a mail
account has therefore never been able to say _where in this mail_.

**Nothing can find words in a body that is drawn but not editable.** The document plugin has
`findInSource` because it owns CodeMirror over the markdown and an offset into the source is something
the editor can be told to scroll to. A mail body and a wiki page are the _rendered_ markdown —
`renderBlocks` from `@note/editor-document/render` — with no source on screen and no map back.

## The shape

**A search is a list of questions, not one.** The type says which containers to ask about and in what
order; each is asked separately, by whichever of the three sources is right for it; each is a section
in one list.

### A. The type says where to look

```ts
export interface SearchScope {
    containerId: string;
    /** The section heading — "This mail", "#backlog", "Personal / INBOX". */
    label: string;
    /**
     * This plugin's own `search` answers this scope, and the index is not asked about it.
     *
     * Declared rather than inferred: an empty iterator cannot mean both "I decline" and "I looked and
     * there is nothing", and the panel has to tell those apart to know whether to ask the index.
     */
    answeredHere?: boolean;
    /** Ask this scope's upstream as well, scoped to this container (ADR 0062). */
    upstream?: boolean;
}

searchContext?(ctx: ContainerContext): SearchScope[] | undefined;
```

Most specific first. Mail answers with the open message, then its folder, then the account;
Rocket.Chat with the open thread panel, then the open room, then the server; a wiki page with itself.

**The default is exactly today.** A type that does not implement this gets one scope — the panel's own
container, `answeredHere` if `impl.search` exists, `upstream` if `impl.searchUpstream` does. So the
current run loop is this model with a list of length one, and phase 1 is a refactor of the loop rather
than a replacement of it.

**Every scope is an ordinary question.** `GET /api/search?container=<id>` is what the server and the
offline PGlite store already answer, and `containers.searchUpstream(containerId, …)` already takes the
container to ask about — the mail service reads the mailbox out of it and the chat service the room.
So there is **no server change**: no new query parameter, no rank tiers, no second recursive walk, no
cache-key change. What was one request becomes two or three, run in parallel, aborted together.

`search` and `searchUpstream` gain `request.scope` — the container being asked about — so the mounted
instance can answer differently for "the mail on screen" and "the account". They are still called on
the **mounted instance** (ADR 0059), because what a plugin can find in a body it has drawn is the whole
point of asking it rather than the index.

### B. Sections, and what happens between them

Each scope is a section, headed by its label, in the order the type gave. Three rules:

- **A hit shown in an earlier section is dropped from later ones.** Nested scopes overlap by
  construction — the open mail is in the folder is in the account — and the nearer section wins. Keyed
  by container id, or by hit id where a scope contributed places inside one. Same shape as `already`
  (ADR 0062), and the consequence is that a page can come back short: twenty asked for, seventeen new.
- **Paging is per section.** Its own offset, its own `hasMore`, its own "more in `#backlog`". Sections
  are separate questions and a single pager across them would have to invent an order they do not
  share.
- **An empty section is not drawn**, unless every section is empty — and then the claiming plugin's
  `emptyMessage` is what the panel says, as it does now.

Filters keep working, and now mean something per section: the type and date filters narrow the
index-answered sections, a type filter that excludes a claimed scope's own type hides that section, and
a date filter does not apply to places inside a container (they have no `updatedAt` of their own). The
panel stops greying the filters out wholesale, which it does today because one claimed container was
the whole search.

### C. The plugin paints the match, exactly as it opens it

The shell does not reach into a plugin's DOM. Finding inside a drawn body and marking it are the same
knowledge, and it is the plugin's:

```ts
/** Paint these, and this one as current. Called with an empty list to clear. */
markHits?(ctx: ContainerContext, marks: { query: string; hits: ContainerSearchHit[]; active?: string }): void;
```

Shaped after `reveal` deliberately: the same dispatch through the `viewKey` → instance registry, the
same "answer if you can, and the shell has an answer if you cannot". `reveal` still means _take me
there_; this is the standing highlight while the query lives. A type that implements neither behaves as
it does today; one that implements only `reveal` marks the hit it was sent to and no others, which is
what the document and the PDF already do.

`@note/ui/lib/find-text.ts` is offered as a **library, not a mechanism**: a `TreeWalker` over an
element, matching across text-node boundaries, a snippet with `<mark>`, a `Range` per match, and
`CSS.highlights` to paint without touching a tree Vue is going to patch. Three plugins would otherwise
write the same walker, and `revealIn` (`@note/ui/lib/reveal.ts`) is the precedent for keeping that kind
of thing shared and optional. A plugin with a better answer for itself — the PDF draws boxes on a
canvas, a table selects a cell — ignores it.

**What a plugin can find is what it has drawn**, and that is what decides which scopes it claims: a
wiki page and an open mail are drawn whole, so "7 places on this page" is exact, while a chat
transcript draws a window of the newest messages and a mail thread keeps older ones collapsed. Those
are containers with index rows, and the index is what finds them — in the next section down.

## Per plugin

|                                             | scopes, nearest first                              | claimed                                                                 | upstream on                              |
| ------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------- |
| **mail**                                    | the open message → the open folder → the account   | the message                                                             | the folder, then the account             |
| **rocketchat**                              | the open thread panel → the open room → the server | —                                                                       | the room, then the server                |
| **mediawiki**                               | the page                                           | the page                                                                | the page (the service resolves the site) |
| **document, table, drawing, workflow, PDF** | itself (the default)                               | itself                                                                  | —                                        |
| **literature**                              | itself (the default)                               | itself — a shelf is searched by author, year and DOI, not by prose rank | —                                        |

Mail and the wiki also gain a `reveal` for a hit with one of these locators: scroll to the match and
make it current, which is `find-text` plus `revealIn`, a few lines each. Rocket.Chat needs nothing new
to reveal — its hits are still messages.

**Not proposed: a wiki page's panel reaching its whole site.** It is the obvious use of the new reach
and it is already answered — the page's upstream scope asks the wiki itself, live, which covers every
other page including the ones that were never mirrored.

## Phases

1. **Scopes and sections, with the default list.** The run loop becomes "run one scope", called once
   per scope in parallel; sections, per-section paging, cross-section dedupe. Nothing changes on screen
   for any existing type — one scope, one section, no heading — which is what makes it testable as a
   refactor. Then mail and Rocket.Chat return real lists, both index-answered. **Ships the contextual
   half with no server change and no new plugin capability.**
2. **Claimed scopes and `markHits`, with the wiki page first.** `request.scope` threaded into `search`,
   the `find-text` library, and one drawn body — no collapsing, no windowing — which is what makes the
   wiki page the right thing to build the seam against.
3. **Mail.** The open mail's body, the expanded messages of a thread, and the `reveal` that lands on
   the words.
4. **Per-scope upstream.** Rocket.Chat asks the open room's upstream before the server's; mail asks the
   open mailbox before the account. The doors take a container id already; what is new is the panel
   asking twice and saying which section it is answering.
5. **Optional, decide later.** A document claiming itself and adding an unclaimed scope for the blocks
   embedded in it, so a word in a table on a page is findable from the page. Scopes in the global
   palette, so `Mod+K` from inside a room prefers that room.

## Risks

- **Two or three requests per run instead of one.** Debounced as now, run in parallel, aborted
  together, and the list is capped — three is the useful depth. Worth a measurement, but each one is a
  query the server already serves at this shape.
- **Cross-section dedupe makes a page shorter than its limit**, so "load more" is the only honest
  control and a per-section count would be a lie unless it is the claimed section's, which is local
  and exact.
- **There is no global ranking any more.** A perfect match three folders away sits below a mediocre one
  in the room on screen. That is the request, said plainly, and the section headings are what make it
  legible rather than mysterious.
- **A type that returns a silly list** — every folder in the account — turns one search into twenty.
  Capped by the panel, and the cap is a number in one place rather than a rule in a manifest test.
- **`CSS.highlights` is not everywhere.** The library's fallback wraps ranges in `<mark>` inside a tree
  the renderer owns; safe only because these bodies are read-only renders, and torn down on every query
  change — which is what the empty `markHits` call is for.
