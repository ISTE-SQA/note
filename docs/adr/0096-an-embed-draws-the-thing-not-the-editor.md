# ADR 0096 — An embed draws the thing, not the editor

- **Status:** superseded by [0083](0083-an-embed-is-the-thing-itself.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Refines:** [ADR 0052](0052-a-platform-type-can-have-a-plugins-face.md) — a container type ships one component, and
  [ADR 0083](0083-an-embedded-document-is-a-document.md) — an embedded document is a document

## Context

`ContainerTypeImpl.render()` returns **one** component for every render mode, and `ctx.mode` tells it
which one it is in. The argument for one component is good and stands: a second, smaller drawing of a
workflow is a second thing to keep true, and it is the one that will quietly stop being true.

The workflow plugin took that as "draw the same thing", and a workflow quoted in a page therefore got
the editor entire — the Add/Step/Runs panel down the right of a card three hundred pixels wide, the
run history polling every five seconds, the trigger simulator, Delete wired to the selection, a
container dropped on the canvas becoming a node — inside a frame that is a paragraph in a document.
With `h-full` resolving against a card that has no height (the block-flow trap of ADR 0083's
neighbourhood), the canvas got what was left, which was a sliver. Reported on 2026-08-29:

> also the embed for a workflow is completely broken, this should be a readonly version of the
> workflow itself, not the whole UI

and then, on seeing the read-only version:

> the pipeline view does not have to be that readonly — autolayout and manual start would be nice to
> have, as well as dragging the positions of nodes — just no content changes

## Decision

An embedded view draws **the thing**. What comes with it is judged by one question — _does this change
what the container says?_ — and the answer, not the mode, decides.

For the workflow canvas that means:

| Kept in an embed                         | Only in the editor                     |
| ---------------------------------------- | -------------------------------------- |
| Pan, zoom, Fit                           | The Add / Step / Runs side panel       |
| The On/Off switch                        | A step's properties                    |
| Run (and the trigger simulator it opens) | Drawing, re-routing and cutting wires  |
| Tidy — ELK re-columns the graph          | Dropping a container in to make a node |
| Dragging a box somewhere it reads better | Delete, and undo/redo                  |

Layout is not content: where the boxes sit says nothing about what the workflow does, which is why
Tidy and a drag are on the left of that table and a wire is on the right. Run and the switch are not
content either — they are the two things a person reading a page about a pipeline most wants to be
able to do to it, and neither changes a step.

The **height** is the view's to supply. `h-full` inside an embed card resolves against nothing, so a
canvas — which has no intrinsic height — claims an aspect ratio instead (`16/10`, clamped), and the
card's width belongs to the page.

The general rule, for the next type that meets this: `ctx.mode !== "full"` drops the _chrome around_
the thing (panels, pickers, histories, dialogs that compose), keeps the thing itself, and keeps the
controls that read or drive it. A view that cannot be drawn without its chrome should say so by
looking wrong in a card, which is a design problem and not a mode problem.

## Consequences

- One component still, one file, one set of behaviour — `quoted` is a handful of `v-if`s and four
  guards, not a second view.
- A run started from a page has no Runs list to appear in, so it says so with a toast. That is the
  only thing an embed says that the editor does not.
- `ctx.permission` is already forced to `view` for a readonly embed (the shell does it), so a plugin
  that wants "cannot edit" rather than "is quoted" has that separately and this ADR does not touch it.
- The polling stops in an embed. A page with six quoted pipelines was six run-history polls.
