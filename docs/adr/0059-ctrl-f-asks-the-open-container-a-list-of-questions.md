# 0059 — `Ctrl+F` asks the open container a list of questions, and the shell draws the answer

- **Status:** accepted
- **Date:** 2026-08-24
- **Revised:** 2026-09-03
- **Absorbs:** 0064, 0088, 0113
- **Related:** [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md), [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

`Ctrl+F` is expected in every container, answered by a panel inside it. `Mod+K` (the palette) and
`Mod+Shift+F` (the filtered start page) are questions about the whole instance; this one is about the
thing being read.

**There are two shapes of answer and one key.** A mail account, a chat server, a folder are asked _what
beneath you matches_ — the hits are other containers, and `GET /api/search?container=<id>` already
answers that. A document, a PDF, a table are asked _where inside you does this appear_ — the hits are
places, and the index cannot answer: it holds one `search_document` row per container, so the most it
can say is "this container matched", once.

**Only the plugin that declared a type knows how to draw a hit on it**, and a subtree search returns
several plugins' types in one ranked list — so "ask the plugin" means the plugin that declared the
_hit's_ type, not the one being searched.

**A mirror is one container holding thousands of things.** A mail account holds every mail, a chat
server every room. With one question per panel, the mail open in the reading pane ranked like one from
a folder nobody opened this year, and the room on screen had no bearing on the order.

## Decision

### 1. The shell owns the panel; the type answers optional questions

The shell keeps everything that is the same everywhere — input, count, keyboard, empty and error states,
paging (twenty at a time). The container type answers up to five questions, each with a default, which
is why every type had a working `Ctrl+F` before any plugin was touched (`packages/plugin-api/src/search.ts`):

```
where   searchContext   default: one scope — this container
find    search          default: the platform index, scoped to that container
draw    renderHit       default: the shell's SearchHitRow — icon, title, path, snippet
go      reveal          default: open the hit's container in a tab (ContainerNavigation, 0028)
mark    markHits        default: nothing is highlighted in the view itself
```

`searchUpstream` (what a mirror has not fetched, [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)) and `emptyMessage` (what "nothing
found" means for, say, a scanned PDF) sit beside them.

- **`search` is an `AsyncIterable`**, following `children()`: a mirror's answer is a round trip and the
  first hit must not wait for the last. The request's `signal` is the panel's — a keystroke cancels the
  query in flight — and a provider that reaches a network must pass it on.
- **A hit is a `RevealTarget` with row extras**: `{ id, containerId, locator?, query?, title, snippet? }`.
  `locator` is opaque to the shell and understood only by the type's own `reveal`. A subtree hit has no
  locator; an in-view hit has one and repeats `containerId`. `id` is not the container id, or a
  find-in-view's hits on one container would collapse into one row.
- **`reveal` and `markHits` are called on the mounted instance in that view**, never a fresh one.
  `ContainerHost` keeps a `viewKey` → instance registry for this; it must release on dispose or a closed
  tab leaks its whole Vue application.
- **The panel belongs to the view.** Its state is keyed by `viewKey`, like `ctx.view` ([0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)):
  one container in two panes has two panels and two queries.
- **A plugin-drawn row gets a shadow root of its own**, one Vue app per custom row with that plugin's
  stylesheets adopted. One root for the list with the union of every plugin's sheets would let
  Excalidraw's and MediaWiki's global CSS repaint somebody else's rows; a ranked list interleaves
  plugins, so no grouping avoids the union. The default row mounts nothing.
- **The shell owns `Mod+F`, everywhere.** `installKeybindings` listens in the capture phase so a
  plugin's editor cannot swallow a global shortcut, so a chord the shell claims never reaches a plugin
  (`findInContainer` in `packages/client/src/lib/shell-bindings.ts`). There is no exemption list: the
  PDF reader is a search provider like any other type.

### 2. A search is a list of scopes, each its own section

```ts
searchContext?(ctx): SearchScope[] | undefined;
interface SearchScope { containerId; label; answeredHere?; upstream? }
```

**The type says which containers to ask about, nearest first, and each is asked separately.** Each
scope is a section of the one list, with its own request, its own paging and its own upstream, answered
by the plugin's `search` (`answeredHere`), or else the index, plus the mirror when `upstream` is set.
`ContainerSearchRequest.scope` tells a provider called several times which question this is.
`answeredHere` is declared, not inferred, because an empty iterator cannot mean both "I decline" and "I
looked and found nothing".

- **The default is one scope**: the panel's container, `answeredHere` if the type has `search`,
  `upstream` if it has `searchUpstream` and no `search` — the old fork written as data
  (`resolveScopes` in `packages/client/src/state/container-search.ts`). One scope is drawn with no
  heading.
- **Capped at four scopes**, because each is a request. They run in parallel, debounced, and are
  aborted together.
- **No protocol or server change.** Every scope is an ordinary `GET /api/search?container=<id>`, which
  the server and the offline PGlite store both answer.
- **A section never lists the container it is about.** The index answers with the subtree _and its
  root_; the root row is dropped. A provider's places inside the scope stay.
- **The nearer section keeps an overlapping hit.** A section claims each hit's own id and its container,
  and one that found places inside something claims that container too. Which hits each section keeps is
  recomputed from every section's raw answer whenever any changes, so the order never depends on which
  request came back first.
- **Filters are offered when at least one section is the index's.**

What each type declares now:

| type                    | scopes, nearest first                            | claimed          | upstream                |
| ----------------------- | ------------------------------------------------ | ---------------- | ----------------------- |
| mail account            | the open conversation → its folder → the account | the conversation | the folder, the account |
| mail folder             | the open conversation → the folder               | the conversation | the folder              |
| mail thread, mail       | itself                                           | itself           | —                       |
| rocketchat server/group | the open room → the server                       | —                | the room, the server    |
| mediawiki page          | itself                                           | itself           | itself                  |
| document                | itself, and its blocks when it has any           | itself (source)  | —                       |
| everything else         | itself (the default)                             | as before        | as before               |

Asking a room's upstream before the server's is also the deeper answer: one room is one request that
returns a page, the server fans out over rooms; one IMAP mailbox is one `SEARCH`, the account walks
them all.

### 3. A row says only what the reader cannot already see

**Every hit row is two lines: where it is, and what matched. The first is optional.** The shell
computes a `HitLocation` (`hitLocation()` in `packages/client/src/components/search/location.ts`) by two
subtractions from the hit's ancestry — a plugin cannot, because it knows neither the list's scope nor
which types capture:

1. **Everything at or above the container being searched.** The palette and start page subtract
   nothing; the reader is standing nowhere.
2. **Everything above the container a click would open** (`openCapture`, [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)). A chat
   message's location is the application and the room, not the "Integrations" folder the mirror is
   filed in.

The row gets `{ entries, text, here }`. `text` is a breadcrumb trimmed to the **nearest** three with a
leading ellipsis — but a fourth level is drawn rather than hidden, because "… /" is a segment wide.
`entries` is the untrimmed list for a row that knows its tree better: the chat row drops the invented
`Channels` level, the mail row the thread level. `here` marks a hit inside the searched container — set
also for every hit in a claimed section — where `title` is the provider's name for a position.

- **Nothing left to say is a line that is not drawn.** Not a blank, not the container's own name.
- **A provider with no name for a position leaves `title` empty.** A document's find-in-view does; a
  PDF says "Page 4".
- **`ctx.view.ref` is the third subtraction**, and only a plugin can make it: a panel hands its rows the
  mounted instance's context, so the chat row drops the open room and the mail row the open mailbox.
  The palette and start page have no `view` and skip it. `ctx` is a `HitRowContext` — a container's in a
  panel, the plugin's own in the palette — so a row narrows with `"container" in ctx`.
- **An upstream hit carries a synthetic path entry** for its room; inside that room's panel the entry
  carries the searched container's id so it is subtracted like the rest.
- Rows also mark the query words in names and paths ([0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)).

### 4. A search finds the page, and lands on the words

**`RevealTarget` carries `query`** — what was typed. `locator` says _where_ and is written by the
provider; `query` says _what_ and is written by whoever typed it. Every search surface fills it; every
type may ignore it and must tolerate it not matching, since the index stems and matches prefixes. A
type that can find the words lands on the **first match in reading order**.

**A reveal into a page carries on into the container the page embeds.** After the view's `reveal`
answers, the shell looks for an instance of the target mounted inside that view (`<hostKey>/<id>` or
deeper) and asks it too — only when the view showed something other than the target (the capture case).
Every miss ends where the page already put the reader: at the block. **The wait for the card to fill is
bounded**, unlike capture's `whenContainerShown` queue: this waits for something that may never exist,
and an unbounded wait would fire the next time that container was embedded, an hour later.

**A block of a page is drawn as its page in a result list, one row per place** (`rows.ts`): the page's
name, icon and path with the block's snippet. Three conditions: the type is `partOfPage`
([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)), its parent is what a click would open (`openCapture`), and that parent is not the
container being searched — inside the page's own panel, the block's name is what tells rows apart.

Rejected, and not to be re-proposed: **indexing a block's text into its page** — it doubles a page's
projection cost on every block edit, returns the words twice, and puts a table's text under the page's
ACL; `toText` excludes embeds for this reason. The derived blocks, `document.section` and
`document.code`, are not indexed at all — their words are their page's ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)). **A
server-side locator** — the indexer would have to learn every type's coordinates, which is what this
seam moved into plugins.

### 5. A view paints its own matches

```ts
markHits?(ctx, { query, hits, active }): void;
```

Dispatched through the same registry as `reveal`, whenever results or cursor change, and with an empty
list to clear — the only teardown there is. It is the plugin's because the shell must not reach into a
tree somebody else's renderer owns. `@note/ui/lib/find-text` walks a drawn subtree into text with a map
back to nodes, so an offset becomes a `Range`; a type whose matches are not text ignores it. Painting is
the CSS Custom Highlight API, styled once in `@note/ui/base.css` (adopted into every shadow root).

- **No fallback without `CSS.highlights`.** Wrapping matches in `<mark>` inserts elements into a tree a
  renderer owns and survives the next patch as stray markup. Such a browser gets the list and the scroll.
- **A mail drawn as its original HTML is searched in.** Its frame has `allow-same-origin` without
  `allow-scripts` (`MailHtmlView.vue` explains why that is not a hole), so a message hands over a list of
  trees, ranges are grouped by document, and the `::highlight()` rule is restated in the frame's own
  stylesheet.

## Consequences

- A type improves its answer in independent steps — scopes, hits, rows, reveal, marks — and each is
  useful alone. Withdrawing a member leaves its default.
- A third surface a plugin mounts into, so a third place its CSS can be wrong.
- **A row must not build a breadcrumb from `hit.path`.** It is the same array in all three lists; that
  is how the old rows were wrong in two of them.
- **A type that is an application over its subtree must declare `openCapture`**, or neither the
  breadcrumb nor the click reaches it — the calendar proved it, reading `… / Work calendar / 2026 /
August` and opening an appointment alone in a tab until it captured.
- Results depend on what is open: a perfect match three folders away sits below a mediocre one in the
  room on screen, and the section headings keep that legible. Two or three index requests per run
  instead of one.
- A section is a heading over a ranked list, not a complete set: paging is per section, and only a
  claimed section can honestly be counted.
- `partOfPage` is read from the loaded bundle, so a row drawn before its plugin loads is drawn as itself
  for one boot. Moving it to the manifest would declare one fact twice.
- The global palette does not take scopes; preferring the open room from `Mod+K` would be a different
  decision.
- Once the shell has claimed `Mod+F`, a plugin cannot take it back without the shell releasing it.

## History

- 2026-08-24 — The shell owns the `Ctrl+F` panel; types optionally implement `search`, `renderHit`,
  `reveal`, with defaults; PDF reader temporarily exempt (was ADR 0059).
- 2026-08-25 — The shell computes `HitLocation`; rows are two lines, the first optional (was ADR 0064).
- 2026-08-28 — `RevealTarget.query`; a reveal continues into the embedded container; a block is listed
  as its page (was ADR 0088).
- 2026-08-28 — `reveal` moved from the search seam to `ContainerNavigation` with `RevealTarget` (see
  [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)).
- 2026-09-03 — `searchContext` scopes as sections and `markHits` replace the one plugin/index/upstream
  fork (was ADR 0113).
- (undated in the records) — The PDF reader became a search provider and the `Ctrl+F` exemption list
  was removed.
