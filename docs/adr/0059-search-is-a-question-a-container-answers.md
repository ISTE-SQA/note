# ADR 0059 — Search is a question a container answers

- **Status:** accepted
- **Date:** 2026-08-24
- **Follows:** [ADR 0013](0013-view-state-belongs-to-the-view.md) (what a view is doing lives outside
  the components drawing it), [ADR 0026](0026-a-shared-ui-library-crosses-into-plugins.md) (a shared
  library crosses into a shadow root), [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md)
  (the platform asks whoever owns the type)

## Context

`Ctrl+F` is expected in every container, answered by a panel inside it. The product has three search
surfaces already and none of them is that: `Mod+K` is the palette, `Mod+Shift+F` is the filtered start
page, and both are questions about the whole instance. The third is `PdfViewer.vue`, which binds
`Ctrl+F` itself and answers it for one plugin.

Two facts narrow the field.

**There are two shapes of answer, and one key.** A mail account, a RocketChat server, a directory and
a library are asked _what is beneath you that matches_ — the hits are other containers, and
`GET /api/search?container=<id>` already answers exactly that (`subtreeFilter` in
`packages/server/src/search/service.ts`). A document, a PDF, a table are asked _where inside you does
this appear_ — the hits are ranges, and the index cannot answer it at all: there is one
`search_document` row per container, so the honest answer it can give is "this container matched",
once, never "here are the eleven places". Both have to arrive in the same panel, because `Ctrl+F` is
one keystroke.

**Only the plugin that declared a type knows how to draw a hit on it.** A RocketChat message wants an
avatar, a sender and a time; a mail wants from, subject and date; a document wants a snippet with the
matched words marked. The shell can draw a good generic row and does — `SearchHitRow.vue` — but a
generic row is a floor, not a ceiling.

And a third, from the same source as ADR 0036: a subtree search returns **several plugins' types at
once**. A search under a directory finds documents, mails and drawings in one ranked list, so "ask the
plugin" cannot mean "ask the plugin being searched" — it has to mean "ask whoever declared the type of
this hit".

## Options

**The shell searches and the shell draws.** Free — the route exists and so does the row. It gives a
correct answer for every type on the first day, and it cannot ever do find-in-view, cannot reach a
mirror's unfetched history, and draws a mail exactly like a drawing. A good phase, a bad ceiling.

**The plugin draws the whole panel.** Maximum freedom, and every plugin then rebuilds the input, the
resizer, the result count, the keyboard navigation, the empty and error states, and the paging. Worse,
it has no answer for the mixed-type list: a directory's panel would be the directory plugin drawing
rows for mail it knows nothing about.

**The shell owns the panel; the container type answers three questions.** Chosen. The shell keeps
everything that is the same everywhere, and each question has a platform default, so a type that
implements none of them still gets a working `Ctrl+F`.

## Decision

`ContainerTypeImpl` gains three optional members. Each has a default, and the default is what makes
this work for every container type before any plugin is touched.

```
search?(ctx, query, signal): AsyncIterable<ContainerSearchHit>
                        default: GET /api/search?container=<id>
renderHit?: Component   default: SearchHitRow.vue
reveal?(ctx, hit): void default: openContainer(hit.containerId)
```

**`search` is an `AsyncIterable`, following `children()`.** A mirror's answer is a network round trip
to somebody else's server (proposal phase 5), and the first hit must not wait for the last. The signal
is the panel's: a keystroke cancels the query in flight.

**A hit names a container and, optionally, a place inside it.** `{ id, containerId, locator?, … }`.
`locator` is opaque to the shell — a character offset, a page number, a cell reference, whatever the
type's own `reveal` understands. That is what lets one panel hold both shapes of answer: a subtree hit
has no locator, a find-in-view hit has one and repeats `containerId`.

**`reveal` is called on the mounted instance in that view, not on a fresh one.** `ContainerHost`
registers each instance under its `viewKey`, and the panel dispatches through that registry. Opening a
tab is what the _default_ does, because a type with nothing better to offer should still take you
there; a type that can show you the place should not have to open a second copy of itself to do it.

### The panel belongs to the view

Its state is keyed by `viewKey`, like `ctx.view` (ADR 0013). The same container open in two panes has
two panels, two queries and two scroll positions, for the same reason it has two scroll offsets: they
are two views, and they are being used to look at different things.

### A plugin-drawn row gets a shadow root of its own

One Vue application per custom row, with that plugin's stylesheets adopted, exactly as
`ContainerHost` mounts an instance.

The alternative — one root for the list, adopting the union of every contributing plugin's sheets — is
cheaper and reintroduces precisely the failure shadow roots exist here to prevent: Excalidraw's and
MediaWiki's global CSS repainting somebody else's rows. A ranked list interleaves plugins, so there is
no grouping that avoids the union without breaking the ordering.

The cost is bounded and paid only by types that opt in. The list pages at twenty; the default row is
an ordinary component in the shell's own tree and mounts nothing.

### The shell owns `Ctrl+F`, everywhere or nowhere

`installKeybindings` listens on the **capture** phase, on purpose: a plugin's editor must not be able
to swallow a global shortcut. The consequence is that a key the shell claims never reaches a plugin at
all, so there is no arrangement in which both the shell and `PdfViewer` bind `Ctrl+F` and the right one
wins. The shell takes it.

`PdfViewer.addressed()` — "several instances are mounted, which of us is this for?" — was the right
question and it does not disappear; it becomes the shell's, answered from the focused pane's active
tab, which is a better place to ask it because the shell is the only thing that knows what has focus.
Until the file type becomes a provider (proposal phase 6) it is exempt from the shell's binding, as a
list of types rather than as a negotiation.

## Consequences

**What this makes easy.** Every container type has a working `Ctrl+F` from phase 1, over everything
indexed beneath it, with no plugin changes. A type improves its own answer in three independent
steps — better hits, better rows, better navigation — and each is useful alone. The global palette can
be rebuilt on the same renderer and the same reveal path, which is what ADR 0060 then needs.

**What it costs.** A third surface a plugin can mount into, and therefore a third place a plugin's CSS
can be wrong. `ContainerHost` grows an instance registry, which is the first thing in the shell that
holds a reference to a live plugin instance — it must be released on dispose or a closed tab leaks its
whole Vue application.

**What would have to change to reverse it.** The three members are additive and all optional, so
withdrawing the seam is deleting them and leaving the defaults. The part that would not come back
cheaply is `Ctrl+F` itself: once the shell has claimed the chord, a plugin cannot take it back without
the shell releasing it.
