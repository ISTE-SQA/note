# 0206 — What a page derives is placed like anything else

- **Status:** superseded by [0003](0003-the-containment-tree-is-a-movable-tree.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Follows:** [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md) — the containment tree is a Loro
  movable tree per root, and `parent_id`/`sort_key` are its denormalisation
- **Follows:** [ADR 0011](0011-document-sections-are-containers.md) — a document's headings are
  containers, derived from its text on every settle
- **Follows:** [ADR 0020](0020-an-embedded-container-belongs-to-the-section-that-shows-it.md) — the heading a
  container's embed is written under is the heading that holds it
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) — and so are fenced code blocks

## Context

Two decisions this repository has already made, each right on its own:

- **The tree document is the authority on placement** (ADR 0040). A REST move writes the document
  first and the columns after; a peer's update writes the columns _from_ the document, on settle.
  `TreeService.reconcile` exists to make the second direction true, and it has to be conservative —
  it cannot tell a stale node from a correct one, so what the document says, goes.
- **A page's text decides where the things on it are filed** (ADR 0011, 0020, 0084). Headings become
  containers; the heading an embed is written under is the heading that holds the container it names;
  a fenced block is a container too. `DocumentProjection` works all of this out on every content
  settle — and wrote every bit of it **in SQL alone**.

So the projection was making placements that the authority on placement had never heard of. Nobody
noticed for as long as nothing settled a tree document at the same time as somebody was typing.

It was reported as a picture that would not stay put:

> I inserted an image into the second section => everything worked fine. Then I dragged it to the
> first section, but now I have two images in the document, and the sidebar lists even three (one in
> first, one in second, and one in top)

The duplicate was a different bug. The third row was this one. The projection filed the picture under
`First section` in `parent_id`; the tree document still said it was a child of the page; the next
settle of that document — which is every create and every move anybody makes anywhere in that root —
compared the two, believed the node, and moved the picture back out to the top of the page. The next
keystroke filed it again. Two authorities disagreeing for ever, and a sidebar drawn from whichever
had written last.

Sections were worse off than that: they were in no tree document at all, because nothing ever placed
them. The only thing that put one there was `TreeService.rebuild`, which builds a document from the
columns and therefore picks them up like everything else — so whether a peer's tree knew about a
page's headings depended on whether that root had happened to need a repair.

## Decision

**A derived container is placed like every other container: in the tree document, then in the
columns.** `DocumentProjection` gathers what it worked out as it reconciles each level and hands the
whole page to `TreeService.arrange` once the columns are written.

1. **One write for the whole page.** `arrange` takes the levels parent-first — a section has to be in
   the document before what is written under it can be placed there — each with its live children in
   the order the text puts them in, plus the ids the text no longer has, which are detached. A level
   whose children are already there in that order is left alone, so an edit that changes no structure
   produces no update, no log row and no broadcast.
2. **Nothing to say is the ordinary case.** A page with no headings, no fenced blocks and no children
   of its own says nothing at all, and most pages are that. Without this, every burst of typing in
   every open document would put its root on the sync bus.
3. **The document's keys win.** Loro's fractional indices are not the keys `betweenMany` produced, so
   `arrange` answers with the key the document gave each container and the projection writes those
   into `sort_key`. Left for `reconcile` to notice, this would surface as every child of every level
   disagreeing on the next settle, and be announced as a move apiece.
4. **`reconcile` is unchanged.** It stays conservative, because it still cannot tell a stale node from
   a correct one. The fix is that there are no longer any placements it has not been told about.

## Consequences

- A peer's tree now holds a page's headings, the fenced blocks in it, and the containers filed under
  each — which is what an offline copy and a second instance see, and what `rebuild` has always
  produced anyway. No migration: the next settle of a document places what it derives, and a `rebuild`
  does it for a root nobody is typing in.
- Placing a level is a Loro move per child, and reading a placement is an index lookup, so the cost is
  the size of the page rather than the size of the tree.
- The projection now depends on the tree service, attached after construction for the reason
  `ContainerService` attaches it: the tree service needs a sync hub to publish through, and that is
  built later. One built without it — a tool, a test that wants the columns and nothing else — writes
  them and stops, exactly as before.
- **The order is the opposite of every other server write**, which does the document first and the
  columns after. The projection cannot: which row stands for which heading is decided by reading the
  rows, and the ids of the ones it is about to create do not exist until it does. It costs a window —
  a tree settle landing between the two writes reverts the filing in the columns — and the window
  closes itself, because the write that follows says the intended thing regardless of what the
  columns were just talked into, and the settle _it_ causes copies that back down. What is not
  recoverable this way is a person moving one of these containers in the sidebar at that moment; the
  text overrules them, which it already did (ADR 0020).
