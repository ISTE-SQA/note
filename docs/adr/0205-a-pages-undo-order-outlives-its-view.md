# 0205 — A page's undo order belongs to the page, not to the view drawing it

- **Status:** superseded by [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) — one undo stack per page,
  which this keeps and re-keys
- **Follows:** [ADR 0204](0204-the-assistants-edit-is-yours-to-take-back.md) — the work that found
  this, and the test that had to be arranged around it

## Context

`PageScope` — the order of undo steps on one page — was keyed by the page's **element**, in a
`WeakMap`. That is a neat way to collect it, and it made the order as short-lived as the DOM node.

Anything that rebuilds a view starts a new one. Opening the assistant beside a document does exactly
that: it puts the document in a column of its own, the host is replaced, and the new element has no
scope, so it gets an empty one. Everything typed before that moment is then unreachable by Ctrl-Z —
**while the document's own `UndoManager` still holds every step of it**, because that belongs to the
document and not to the view. The key is not lost, only the order of it.

Measured in a browser on 2026-09-21 while writing `e2e/undo.spec.ts` for ADR 0204: the test had to
open the assistant _before_ typing anything, or the second press of Ctrl-Z did nothing at all. A test
arranged around a defect is how this one was found, and is the reason it is not being left.

## Decision

**The container is the key. The element is only a fast path.**

`scopeFor(root)` looks the element up first, and on a miss asks for the scope of the container that
element is drawing (`data-note-container`, which the shell already puts on every plugin root). The
element is then pointed at that scope, so the common case stays one map lookup.

- **A page with no container** — a composer bound to a draft, an editor in a test — keeps what it had:
  a scope per element, thrown away with it.
- **The map of containers is bounded** at the sixteen most recently used. A `WeakMap` collects itself
  and a `Map` keyed by a string cannot, and the thing this is for is a window somebody leaves open for
  a working week (ADR 0039), which would otherwise accumulate one entry per page it had ever drawn.
  Sixteen is "the pages you are working in", and losing the seventeenth costs an undo somebody was
  very unlikely to reach for.

**Two views of the same page now share one order.** That is the right answer rather than a compromise,
and it is very nearly what already happened: the undo manager belongs to the _document_ (ADR 0084), so
a second view of the same page has always taken back what was typed in the first. This makes the
_order_ agree with the manager that was already shared.

## Consequences

- **Ctrl-Z survives the layout moving around it** — opening the assistant, splitting a pane, dragging
  a tab to another column. The order is the page's, and the page is still open.
- **A page that is closed and opened again finds its old steps unreachable, and says nothing.** The
  scope may still be remembered, but the steps in it name a document whose editors are gone and whose
  manager went with the document handle; each answers `false` and is walked past, which is the loop
  that already existed for a stale step.
- **The scope's stack is still unbounded, and holds one entry per commit rather than per merged undo
  step.** A burst of typing is one step to Loro's manager and nineteen entries here, because `onPush`
  fires per commit; the surplus entries have nothing to give and a single press drains them all. It
  was invisible while a scope died with its element and it is worth knowing now that one does not —
  the cost is a pointer each, and the alternative (guessing which pushes Loro merged) risks dropping
  an entry that _was_ reachable, which loses an undo rather than a few bytes.
