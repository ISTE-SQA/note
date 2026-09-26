# ADR 0097 — An answer is rendered while it is half-written

- **Status:** superseded by [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Refines:** [ADR 0051](0051-a-message-is-a-document.md) — a message is a document, and
  [ADR 0001](0001-document-editor-core.md) — an embed is in the text

## Context

Markdown is rendered from a finished string everywhere in the product except one place. An agent's
answer is parsed and drawn again on **every token**, so every construct in it is drawn in each state
it passes through on the way to being written — and one of those states means something else.

`!embed[019ff…]{mode=link}` is a reference: a chip in the sentence that names the container. Halfway
through it is `!embed[019ff…]`, which is not a half-written embed to the parser but a complete one
with **no options**, and an embed with no options is `mode=embed`: the container itself, full width.
`EmbedHost` mounted in `onMounted` and never looked again, so that first reading was final. Reported
on 2026-08-29, with two screenshots of one answer:

> the first screenshot shows how the initial answer renders / the second shows it after a reload /
> this is weird

The agent had just built a workflow and named it. The live answer had the whole pipeline canvas
sitting between two sentences; the reloaded answer had the chip, because on a reload the source is
complete before anything is drawn. Two renderings of one document, which is the thing a single
renderer exists to prevent.

## Decision

**Rendered markdown draws what the source says now, not what it said when it was first mounted.** An
embed is redrawn when the container or the mode it was given changes, into a **fresh element**: the
shell attaches a shadow root to the element it is handed and a shadow root cannot be taken off again,
so a chip mounted into the same element afterwards would be light DOM under a root with no slot — that
is, invisible. The mount is generation-counted, because drawing is asynchronous and two of them can be
in flight when a source changes twice quickly.

**A source that is still being written holds back its unfinished tail.** The renderer cannot know a
string is still growing, so the caller that does know says so: the chat cuts a trailing embed off the
answer while the turn streams (`asFarAsItIsWritten`). One token later at worst, and it is what keeps a
container from being mounted and unmounted for the space of a frame.

The two are belt and braces on purpose. The trim is what a reader sees — no flash of the wrong thing.
The redraw is the invariant, and it holds for anything that changes a drawn embed, including whatever
grows a source next.

**The mock provider streams a long word in pieces**, twelve characters at a time, because a model's
tokens are not words. It also names what it creates the way `prompt.ts` asks a model to. Neither is
decoration: without both, nothing below the browser could produce `!embed[019ff…]` as an intermediate
state, and the bug was invisible to every test in the repository while being obvious in a screenshot.

## Consequences

- A reference the agent writes appears a token later than the id does, and never as a card first.
- `EmbedHost` keys its mount point by `containerId:mode`, so a redraw is a new element and the
  dataset it carries back (`chrome`, `size`, `state`) is never the previous drawing's.
- The mock's answers arrive in more, smaller frames. Nothing asserts a frame count; what it changes is
  that the e2e suite now exercises the incremental renderer rather than one whole-string render.
- The general rule for the next streaming surface: **a construct at the end of a growing string has no
  meaning yet.** If it needs one, wait for the next token.
