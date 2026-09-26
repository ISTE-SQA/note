# Proposal — search in every container

- **Status:** proposed
- **Date:** 2026-08-24
- **Opens:** ADR 0059 (the search seam), ADR 0060 (search capture), ADR 0061 (the local copy is a database)
- **Closes:** ADR 0044 (offline search is over what you have) — superseded by 0061 when phase 4 lands

## What was asked for

`Ctrl+F` in every container, answered by a resizable sidebar inside the container — the shape
RocketChat's thread panel has. Four requirements, in the order they were given:

1. **Every container type**, with a reasonable answer for each: `Ctrl+F` on a mail account or a
   RocketChat server searches the whole of it, not the one screen that is loaded.
2. **The container decides how a hit is drawn.** A chat message and a document are not the same row.
3. **Clicking a hit navigates to it** — in mail, RocketChat and the library that means opening the
   right room, folder or record, not a bare container in a new tab.
4. Two later additions: the **global** search UI should be rebuilt on the same parts, and a container
   should be able to declare that it **handles search for everything beneath it** — a RocketChat
   message found from anywhere opens the RocketChat client with that room and that message showing.
   Opening the channel directly still searches only that channel: capture does not disable scoping.

## What is there now

More than it looks, and in the right shape.

- **Subtree search already works server-side.** `searchQuerySchema.container` is "the container itself
  and everything beneath it", implemented as a recursive CTE in
  `packages/server/src/search/service.ts` → `subtreeFilter`. No server work is needed to scope a
  search to the container you are in.
- **Every container has an index row**, fed through ADR 0036's projection door
  (`packages/server/src/containers/text.ts`). A mirrored mail, a wiki page and a RocketChat message
  all declare `document@1`, so their bodies are indexed, not just their titles.
- **A hit already carries its ancestry.** `SearchHit.path` is populated root-first so the UI can show
  a path without a query per hit (`packages/server/src/search/service.ts` → `paths`). Capture
  resolution is therefore a walk over data already in hand, with no extra round trip.
- **A pullable panel edge exists.** `packages/client/src/components/layout/PanelResizer.vue` already
  does collapse-on-drag and reopen-on-drag, for the sidebar and the agent.
- **A hit row exists** for the general case: `SearchHitRow.vue`, `SearchSnippet.vue`.
- **Mounting a plugin component in a shadow root with that plugin's stylesheets** is
  `ContainerHost.vue` plus `stylesheetsFor()`; the panel needs the same machinery at a new call site.
- **One plugin already implements `Ctrl+F`** for itself: `PdfViewer.vue`, whose `addressed()` answers
  "is this keystroke for me" across several mounted instances. That question does not go away; it
  moves into the shell.

## What is missing

- No container-scoped search surface at all. `Mod+K` is the palette, `Mod+Shift+F` is the filtered
  start page, and both are about the whole instance.
- **No way to ask a plugin what is inside it.** `ContainerTypeImpl` has `children()`, `toText()` and
  `capabilities`, and nothing that means "find". This is the seam ADR 0059 adds.
- **Find-in-view is not expressible.** The index says "this container matched" once; it cannot say
  "here are the eleven places". A document's `Ctrl+F` needs hits that are ranges, not containers.
- **A mirror's unmirrored history is invisible.** A RocketChat room is fetched a page at a time
  (ADR 0023), so the index holds only what somebody scrolled to. "Search the whole thing" has to
  reach the upstream server, which means a server-side door and a service that answers it.
- **Offline, a container-scoped search would silently lie.** ADR 0044 deliberately does not honour
  `container`, so the panel would return matches from the whole instance while appearing to answer a
  narrower question — the exact failure that ADR names.

## The shape

Three questions, each with a platform default, which is what makes "every container" reachable in
phase 1 rather than phase 6:

| Question                            | Default                          | Overridden by                 |
| ----------------------------------- | -------------------------------- | ----------------------------- |
| **find** — what matches inside me?  | `GET /api/search?container=<id>` | `ContainerTypeImpl.search()`  |
| **draw** — how is one hit rendered? | `SearchHitRow.vue`               | `ContainerTypeImpl.renderHit` |
| **go** — what happens on click?     | `openContainer(hit.containerId)` | `ContainerTypeImpl.reveal()`  |

ADR 0059 states the seam, ADR 0060 states capture, ADR 0061 states the offline store.

## Phases

Each phase leaves the tree runnable and is a commit or a small series of them.

### Phase 0 — record the decisions

This document, ADR 0059, ADR 0060, ADR 0061. No code.

### Phase 1 — the panel, universal

- `state/container-search.ts`: search state keyed by **view**, not by pane or container — the same
  container open in two panes searches independently, for ADR 0013's reasons.
- `ContainerSearchPanel.vue` in the tab body of `EditorPane.vue`, beside `ContainerHost`, with
  `PanelResizer` as its edge.
- The shell's `Ctrl+F` binding in `lib/shell-bindings.ts`, exempting `file` so the PDF reader does
  not regress before phase 6 folds it in.
- Default provider, shell rows, click opens a tab. Paging by the `IntersectionObserver` sentinel the
  start page and the notification centre already use.
- Offline: the panel says it cannot scope and offers the whole-instance search instead. Removed in
  phase 4.

**Ships working search in every container type**, by title and body, over everything indexed beneath it.

### Phase 2 — the seam, with its first consumers

- `ContainerSearchProvider` on `ContainerTypeImpl` (ADR 0059).
- The viewKey → instance registry in `ContainerHost`, and `reveal` dispatch through it.
- Per-row shadow roots for plugin-drawn rows.
- **Built together with document and PDF find-in-view**, because a seam with no consumer is a guess —
  and because `Ctrl+F` in a document answering "this document matched" once would be the feature's
  worst first impression. `PdfViewer`'s own handler and its `addressed()` go away here.

### Phase 3 — capture, and the global search UI

- `searchCapture` on the container type declaration; resolution in `openContainer` (ADR 0060).
- The palette and the start page rebuilt on phase 2's hit renderer and reveal path.
- The queue for a reveal that arrives before its capturing instance has mounted.
- RocketChat and mail declare capture and implement `reveal`.

### Phase 4 — the local copy becomes a database

Independent of 1–3; can be built in parallel or slotted after them.

- PGlite in the main process, `memoryfs`, persistence by sealed `dumpDataDir()` checkpoint (ADR 0061).
- The harvest pass writes `container` and `search_document` rows instead of an FTS5 table.
- The search SQL extracted so both sides share one source, with the ACL filter injected server-side.
- Offline honours `container`, `from`, `to` and `type`; phase 1's refusal is removed.
- ADR 0044 stamped superseded; ADR 0041 amended with the projection rule.

### Phase 5 — the mirrors search upstream

The heaviest phase, and the one that answers requirement 1 for mail and RocketChat.

- A server-side `container.search` RPC door, modelled on ADR 0036's `container.toText`: the platform
  checks the permission, dispatches to whoever owns the type, and holds the bounds.
- A **bounded pull** for the assistant — ADR 0035's "pull, never push" permits it, and it is a
  genuinely useful agent operation, so `docs/agent/operations.md` gains a row per type. (This said
  `risk: "read"` when it was written; see [ADR 0063](../adr/0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) for
  why an outbound read is 🔵.)
- Mail: IMAP `SEARCH`. RocketChat: `chat.search`. MediaWiki: `list=search`.
- Mirror-on-demand, so an upstream hit becomes a real container that can be opened.

### Phase 6 — the rest

Table, excalidraw, workflow and calendar providers; the library's field-aware search (author, year,
DOI); custom rows for mail and RocketChat; filters in the panel reusing `SearchFilters.vue`; panel
width in preferences; an e2e case per container type.

(Built. Two gaps, both in `docs/STATUS.md`: the drawing and the workflow have unit tests and a browser
check rather than an e2e, and a `structural` type — a wiki site, a calendar period — still has no pane
to press `Ctrl+F` in.)

## The risks worth naming now

- **Per-row shadow roots cost a Vue application per row.** Bounded — the list pages at twenty, and the
  default row needs no root at all, so only types that opt into a custom row pay. The alternative, one
  root adopting the union of every contributing plugin's stylesheets, risks exactly the cross-plugin
  CSS collision that shadow roots exist here to prevent.
- **`Ctrl+F` is all-or-nothing.** The shell's keybinding layer is capture-phase, so a plugin can never
  see a key the shell claims. Either the shell owns `Ctrl+F` everywhere or it owns it nowhere; the
  exemption in phase 1 is a list of types, not a negotiation.
- **A capturing type that does not implement `reveal` makes things worse** — it opens the client and
  shows nothing. This must be a manifest test, alongside the one that already fails an unclassified
  capability.
- **PGlite ships ~17 MB of assets** (10 MB wasm, 6.3 MB data, 0.4 MB initdb) into the asar, is
  single-connection, and `drizzle-orm/pglite` hands back a different row shape from `postgres-js`.
- **A checkpointed dump is not continuous durability.** A crash loses the delta since the last
  checkpoint. For a cache that is a rebuild rather than a loss, which is why it is acceptable here and
  would not be for anything of record.
