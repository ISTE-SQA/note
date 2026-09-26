# 0028 — Opening is a gesture: a click inside a view is a glance, and an application captures what is beneath it

- **Status:** accepted
- **Date:** 2026-08-16
- **Revised:** 2026-09-21
- **Absorbs:** 0060, 0087, 0157, 0208, 0209
- **Related:** [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)

## Context

What opens when somebody clicks something is a question about **which gesture** they made, not about
what the target is. Three questions hang off that, and each was first answered wrongly by reading a
flag too broadly or a feature too narrowly:

- **Structural types.** `structural: true` was introduced so that a single click on a directory in the
  sidebar expands it rather than opening an empty pane. Code then read it as "this type has no view at
  all", so double-clicking a folder did nothing and the directory plugin's listing could not be put in a
  pane. The flag is load-bearing elsewhere and must not be removed: it decides that a single click
  expands, that a paste lands _inside_ a row, and that the chevron has its own column.
- **Applications over a subtree.** A RocketChat server, a mail account, a calendar and a document are
  applications over their own subtree. A message opened alone is a message with no room around it, a
  mail with nothing to reply with, an appointment with no week, a paragraph with no page. Capture began
  as a search-only flag (`searchCapture`), and an embedded event, a followed reference, a transcript
  chip, a notification and a plugin's `ui.open` all kept landing in a bare tab. All of those are
  **programmatic navigation**: something on screen referred to a thing and a person clicked the
  reference. The sidebar is not: there a person points at one row in the one place that shows where
  everything lives.
- **Tab litter.** Every click on something inside a page opened a permanent tab, so reading through a
  wiki left a strip of tabs to close by hand. A browser-style tab history with ← → arrows and links
  followed in place was tried and rejected by the user the same evening.

## Options

- **Leave capture to each call site.** It is a walk plus an outermost-versus-nearest rule; restated at
  fifteen call sites it is wrong at the ones nobody thought about. This is what existed by omission.
- **A `navigable` method on the type ("given this descendant, what should open?").** Resolution happens
  before the target's plugin is loaded, so answering would mean loading a plugin to ask it about
  navigation. A manifest flag is answerable from the registry the shell already holds.
- **A route or deep-link grammar per type.** The product already has one identifier for a place: a
  container id.
- **Resolve to the nearest capturing ancestor.** Wrong for nested applications: a message's path is
  `… / server / group / channel / message`, and "open the chat client" means the server.

## Decision

### 1. `structural` is about a single click, not about a view

**`structural` says what a single click on the sidebar row does. It says nothing about whether the type
can be drawn.** In the sidebar, **single click expands, double click opens** — the same pair as the
preview tab everywhere else in the tree. `ContainerHost` asks `render(mode)` of every registered type.
A structural type whose plugin draws nothing gets the platform's own listing of its children
(`components/listing/ContainerListing.vue`, the same `@note/ui/container-list` a directory uses), so
there is always something behind the deliberate gesture and `openContainer` has no structural branch.
A plugin that grows a view takes the pane back by existing.

### 2. Capture is resolved in the one door, by default

**`openCapture: true` on the container type declaration** (manifest, beside `structural` and
`referencable`) means _this type is an application over everything beneath it_. Mail, RocketChat,
calendar and document declare it (`packages/plugins/*/manifest.ts`); the document declares it so that a
section, code fence or table opens the page scrolled to it ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).

**Capture is resolved in `openContainer` (`packages/client/src/components/search/navigate.ts`) for
every open, by default.** The palette, the start page, a notification, a deep link, an embed and
`ui.open` all arrive there. `openSearchHit` is an ordinary caller; its only privilege is that it brings
a `locator` and an ancestry that came free with the query.

- **Outermost capturing ancestor, root-first.** Where two capturing claims nest, the outer one is the
  application. A channel is not a smaller RocketChat.
- **Ancestry.** A search hit brings its own path. Every other door walks up with `loadAncestors`: one
  request per uncached level, cached in `containersById`, stopping at the first ancestor the reader may
  not see. The walk is skipped entirely when `anythingCapturesOpen` is false.
- **Delivery through `reveal`.** The capturing container is opened `exact`, and the target is handed to
  it through `ContainerNavigation.reveal(ctx, RevealTarget)` — `{ containerId, type, title, path?,
locator? }`, of which `ContainerSearchHit` is an extension ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)). The reveal is queued
  **by container** (`whenContainerShown`), because the tab may not exist yet. `revealIn` then asks an
  embedded instance too, so a hit in a table cell lands on the cell.
- **A type that captures must implement `reveal`.** Capture without it opens the application and throws
  away what was clicked. Nothing enforces it today: the comment on `openCapture` in
  `packages/protocol/src/plugins.ts` says `manifests.test.ts` fails such a declaration, and it does not.
- **The fallback is `exact`, and it has to be.** A `reveal` that answers `false` (or throws) ends in an
  exact open of the target. Without `exact` that open would be captured again and go round for ever.

**A caller that means the container itself passes `exact`** (`OpenOptions.exact`, `UiApi.open(id,
{ exact })`):

- the sidebar — click, double-click, a favourite, a container just created there;
- a container dragged into a pane or tab strip (these go straight to the layout);
- a plugin that _is_ the application putting one of its own insides into a tab — the narrow chat
  client's room, a mailbox's "open in a tab", the calendar card's "Open", a person card, a file under a
  message, a mail attachment;
- call sites that name one specific container: the start page's suggestions (recorded after capture,
  so every entry was opened as itself), the workflow editor's "Open it", and "Open the whole document"
  on sections and code blocks.

**The default is capture, not `exact`.** A call site added a year from now is programmatic navigation
until somebody says otherwise.

**Two things are never captured** (`capturedOpen`, one check each, instead of `exact` at every site):

- **A container of type `file`.** Under a message, a mail or a page it is an attachment; the file's
  own viewer is where it is read and where a locator (a PDF page) means anything. This holds for search
  hits too.
- **An open into the view it came from.** `OpenOptions.from` is the caller's view key; only embeds
  (`EmbeddedContainer`) pass it. If the capturing container is the target's **parent** and is mounted
  anywhere along that key, the target opens as itself. Only the parent: a capturing container further
  up is a different place in the same view (a quote from another room switches room), and that is what
  capture is for. `UiApi.open` does not pass `from`.

### 3. A click inside a view opens a temporary tab

**A click on something inside a view opens the temporary tab** — the italic preview tab a single
sidebar click opens, which the next such click replaces. Double-clicking or dragging the tab keeps it.
This covers `ui.open`'s default, an embed's caption, a reference badge, a row of the platform's listing
and a wiki link.

`ui.open(id, { permanent: true })` is for opens that are not a glance: the explicit **"Open in a tab"**
actions, and a container the plugin **has just created** for the reader to work in (a new event, the
tail of a split series, a new directory, a forked chat). `replace` keeps its own meaning.

**There is no history of containers and no back button in the tab strip.** A view that rearranges
itself by the room it has tells the shell with **`ui.backStep(label, go)`**, which returns the way to
withdraw it (`state/tab-history.ts`). Steps stack; `Alt+←` and a mouse's back button take the newest;
the chords are not taken while the caret is in text, because on a Mac `Alt+←` moves a word. Users of it:

- **Mail folder and chat server below their split width:** one column, the thread or room drawn
  **over** the list, not in place of it, so the list keeps its scroll. Widening brings both columns back
  with the same thing open — which is why this is a view step and not a tab.
- **Mail account below 420px** (`SPLIT_AT` in `MailAccount.vue`): no rail; the rail becomes a menu at
  the head of the folder list, "Write a new mail" first.
- **Calendar below 480px** (`CARD_ROOM`): the event covers the grid in the same tab instead of the
  26rem card.
- **The library:** a source read on its own covers the list.

## Consequences

- An embedded appointment opens the calendar on its day, a reference to a message opens the chat at
  that message, a notification about a mail opens the mailbox. A new type opts in with one flag and one
  method.
- **The sharpest edge:** the flag is a claim about a **subtree** while `reveal` decides about **one
  container**, and nothing forces them to agree. A `reveal` that declines leaves the application up and
  opens the target beside it — two tabs. Predictable cases pass `exact`; files are exempt by type.
- A future capturing type whose files really are better read in context would need a type-level
  opt-out. None has one.
- Opening pays for a walk, bounded at eight levels; a capturing ancestor deeper than that is missed.
  With no capturing type installed the cost is one boolean.
- A table from page A embedded in page B opens page A at the table: a table is part of a page.
- Editing does not keep a temporary tab; only double-click or drag does. That is why a just-created
  container opens permanent. Keeping a temporary tab on first edit (as VS Code does) is the follow-up if
  this bites.
- A phone has no preview tabs, and its back gesture reaches further than `backStep` ([0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)).
- **To reverse capture:** take the resolution out of `openContainer`, delete `exact` from `OpenOptions`
  and `UiApi.open` — and every door but search opens a bare container again.

## History

- 2026-08-16 — `structural` is a claim about a single click; `openContainer` opens a structural type
  when `hasView`, otherwise reveals it in the tree (was ADR 0028).
- 2026-08-24 — `searchCapture`: a search hit opens its outermost capturing ancestor, handed the hit
  through `reveal` (was ADR 0060).
- 2026-08-28 — Capture generalised to every open as `openCapture`, resolved in `openContainer`, with
  `exact` for the sidebar, drags and a plugin's own insides; `reveal` moved to `ContainerNavigation`
  (was ADR 0087).
- 2026-09-13 — A file is never captured, and an embed's open is not captured into its own parent; more
  call sites pass `exact` (was ADR 0157).
- 2026-09-21 — Tab history with ← → arrows and in-place wiki links; one-column mail and chat panes;
  `ui.backStep` (was ADR 0208).
- 2026-09-21 — Tab history, its arrows and in-place navigation removed; a click inside a view opens a
  temporary tab, `permanent` for "Open in a tab" and new containers (was ADR 0209).
- (undated in the records) — A structural type with no view gets the platform's `ContainerListing`
  instead of being revealed in the tree; the calendar below 480px covers the grid in the same tab
  instead of opening a temporary tab.
