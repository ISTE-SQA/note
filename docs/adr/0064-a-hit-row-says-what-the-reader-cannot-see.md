# ADR 0064 — A hit row says what the reader cannot already see

- **Status:** superseded by [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-25
- **Follows:** [ADR 0059](0059-search-is-a-question-a-container-answers.md) (the container type draws
  its own hit), [ADR 0060](0060-a-container-captures-its-subtrees-search.md) (a hit inside a claimed
  subtree opens the container that claimed it), [ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)
  (a hit that is not a container yet)

## Context

There are three result lists — the palette, the start page, and a container's own `Ctrl+F` panel — and
after ADR 0059 they draw the same rows, from the same components, by design. What they do not share is
**what the reader can already see**, and every row was written as though they did.

The symptoms were all one symptom.

- A document's find-in-view headed each hit "Match 1", "Match 2", "Match 3". A heading whose entire
  content is that a list is a list, sitting above the only thing on the row worth reading — and the
  panel's own summary already says "3 results".
- A chat message drew `#backlog` on every row **of the panel attached to `#backlog`**, and drew only
  `#backlog` in the palette, where the reader has no idea which of four chat servers that is.
- The shell's own row put the full breadcrumb on hits found under a folder, which is the folder the
  panel is attached to, repeated twenty times down the left of a 340px column.
- A mail row was three lines — who, subject, quote — and the location it did show was the mailbox and
  never the account.

Underneath: a row was building its own answer out of `hit.path`, and `hit.path` is the same array
wherever the hit is drawn. Two things are needed to shorten it and **a plugin has neither**: what this
list is scoped to, and which container types capture a subtree (ADR 0060). The shell has both.

There is also a shape question the "Match 1" case exposes. Two of a hit's fields are _what it is
called_ and _where it is_, and for the two shapes of hit (ADR 0059) they swap: a hit that names another
container is called by that container's title and is located by its ancestry, while a hit inside the
container being searched has no ancestry worth mentioning and is "located" by a position — "Page 4" —
that only its provider can name.

## Options

**Leave it to each row.** No new contract; every `renderHit` gets told the scope and works it out.
Cheapest to build and it multiplies: the capture rule (ADR 0060) would be reimplemented in each plugin
that wants a correct breadcrumb, wrongly in at least one of them, and the palette's rows and the
panel's rows would drift apart again the moment two plugins disagreed about how much to say.

**Give the shell a switch per list.** `compact`, `stacked`, `relativeTo` — which is what was there, and
what produced the four symptoms above: three boolean props that each list set from taste, so the same
hit was a different shape in each and none of the shapes was derived from anything.

**Compute the location in the shell, hand it to the row.** Chosen. The shell subtracts what the reader
can see and passes the remainder; the row decides how to draw it, and a row that knows its own tree
picks which levels of it a person would say out loud.

## Decision

**Every hit row is two lines: where it is, and what matched. The first line is optional.**

The shell computes a `HitLocation` for each row — `hitLocation()` in
`packages/client/src/components/search/location.ts` — as two subtractions from the ancestry the hit
already carries:

1. **Everything at or above the container being searched.** A panel scoped to a subtree repeats that
   subtree on every row, in the one place on the screen where it is beyond doubt. In the palette and
   the start page nothing is subtracted, because the reader is standing nowhere.
2. **Everything above the container a click would open** (ADR 0060). A chat message's location is the
   chat application and the room; that the mirror is filed under "Integrations" is where this instance
   keeps its accounts, not where anything was said.

What survives is handed to the row as `{ entries, text, here }`: `text` is a breadcrumb, trimmed to the
**nearest** three with a leading ellipsis, and `entries` is the untrimmed list for a row that knows
better. The ellipsis has to earn its place — a fourth level is drawn rather than hidden, because "… /"
is a segment wide and spending it to conceal one folder buys nothing and reads as "this is buried
somewhere", which is the opposite of the truth. `here` marks the other shape of hit — one _inside_ the container being searched — where there
is no ancestry and `hit.title` is the provider's own name for a position.

Two rules follow, and they are the whole of the behaviour:

- **Nothing left to say is a line that is not drawn.** Not a blank line, not an ellipsis, not the
  container's own name: the row becomes the snippet.
- **A provider with no name for a position leaves `title` empty.** A document's find-in-view does; a
  PDF says "Page 4", because that is a name a reader can use.

The same chat message therefore reads `Anna · Rocket.Chat / #backlog` in the palette,
`Anna · #backlog` in the server's panel, and `Anna` in the room's — without any of the three lists
knowing why.

## Consequences

**A row cannot draw a breadcrumb on its own any more**, and should not: `hit.path` is still there and
still honest, but it is the same in all three lists and using it is how the old rows were wrong.
`renderHit` gains `location` beside `hit` and `ctx`.

**A plugin's own hierarchy stops leaking into the location.** RocketChat mirrors a server as
`server / Channels / room` and the middle level is a section this product invented for its sidebar;
mail hangs a message off a thread whose title is the subject that is already on the row's second line.
Both rows filter `entries` to the levels somebody would say out loud, which is knowledge only the
plugin has and is the reason `entries` is exposed at all.

**There is a third subtraction the shell cannot make, and a plugin can.** A chat server is _one_
container holding every room, so the panel attached to it is scoped to the whole server whether the
reader is looking at `#backlog` or at nothing — which is the case the report actually described
("when I have RC open, only the chat part remains, and if I have that specific chat open that is
dropped too"). What is on screen beside the panel is view state (ADR 0013), and `ctx.view.ref` gives a
row the same ref the view keeps it in, because a panel hands its rows the mounted instance's own
context. So the chat row drops the open room and the mail row drops the open mailbox, one level below
where the shell's scope can reach. The two lists that stand nowhere have no `view` on their context and
skip it, correctly.

**A type that is an application over its subtree has to say so, or none of this reaches it.** The
calendar was the case that proved it: its entries are containers filed under folders the plugin makes
itself, so a hit read `… / Work calendar / 2026 / August` — a leading ellipsis standing for the single
folder above a calendar at the top of the tree, over two levels of shelving nobody made — and clicking
it opened the appointment alone in a tab, which is a date with no week around it. `reveal` had existed
since ADR 0059 and could only ever be reached from _inside_ the calendar. One `searchCapture: true`
(ADR 0060) fixes the going and the front of the breadcrumb at once, and a `renderHit` on the event
drops the periods and says the thing no index can know: **when it is**.

**An upstream hit (ADR 0062) has to be comparable.** Its room is not a container here, so it carries a
synthetic path entry — and inside that room's own panel the entry now carries the _searched
container's_ id, or a search in `#backlog` would leave the mirrored rows silent and the upstream rows
saying `#backlog`.

**The scope is per list, not per session**, so a row is drawn correctly by construction wherever it is
mounted, and a new result surface gets it by passing or not passing one prop.

To reverse it: delete the `location` prop, and every row goes back to `hit.path` — and to being right
in exactly one of the three lists it appears in.
