# 0085 — A diagram is a program, and one language server draws every one of them

- **Status:** accepted
- **Date:** 2026-08-27
- **Revised:** 2026-09-06
- **Related:** [0036](0036-a-containers-text-is-its-plugins-answer.md), [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0001](0001-a-document-is-markdown-source-in-one-dialect.md)

## Context

[HyLiMo](https://hylimo.github.io) is a hybrid live modelling tool: a UML diagram is a program in a
language called SyncScript, and the picture is what running it produces. Editing works from either end —
drag a box and the line that placed it is rewritten; edit the line and the box moves — so there is no
model file beside the source and nothing to drift.

It is published as an npm alpha (`@hylimo/*`) and is a _toolkit_, not a component: a language server that
parses, interprets, lays out and answers LSP requests; a sprotty canvas that renders the layout and turns
gestures into edits; and a Monarch grammar. Its one reference host is built on Monaco and VS Code's web
API — about 30 MB of editor infrastructure — in a product where CodeMirror already edits every document,
cell and message.

## Decision

The plugin is `packages/plugins/hylimo`, type schema `hylimo@1`.

### 1. The editor is CodeMirror, running HyLiMo's own grammar

`@codemirror/lsp-client` for the language server, and a small Monarch interpreter (`src/lib/monarch.ts`)
that runs upstream's published `monarchTokenProvider` as a CodeMirror `StreamParser`.

- **Not Monaco:** a second editor with its own keymap, theme, scrollbars and its own copy of the CRDT
  binding problem, for one container type.
- **Not a hand port of the grammar:** SyncScript has no keywords; every token is decided from position,
  with one identifier regex repeated five times with deliberate differences. A port is a second grammar to
  keep equal to the first. What was ported is the engine (regex rules, `next`/`switchTo`, `@rematch`,
  `@pop`, `include`), so a version bump brings grammar fixes.
- Monarch rules match `\n` (`includeLF`); CodeMirror gives a parser one line without it. The newline
  transition is applied at the start of each line by matching the rules against a synthetic `"\n"` and
  keeping only the state change.

### 2. Two language servers per page, shared, started lazily

A **primary** server holds documents and answers the editor; a **secondary** does only layout, so a
diagram stays responsive while another is laid out (layout is a synchronous interpreter run with a step
budget in the millions). They never address each other: every `remote/*` message is relayed by the page
(`src/lib/language-server.ts`).

- **Shared by every diagram in the page.** Four embedded diagrams would otherwise be eight workers. The
  server keys by URI, and **each mounted view gets its own URI**, so the same diagram in a tab and
  embedded beside it renders twice, live.
- **Lazy and leased.** Most pages that mount this plugin show no diagram. `acquireLanguageServer` counts
  leases; the last release takes the workers down **after a minute**, so switching tabs (unmount and mount
  in one frame) does not pay a second startup.

### 3. The diagram is the embed, not a picture of it

One view in every render mode, with the source pane collapsed outside a tab. Unlike a drawing
([0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md)), a diagram has a definite size and is worth having live.

- **The wheel is the page's until the diagram is clicked**, and letting go re-fits it
  (`DiagramCanvas.vue`). Upstream's zoom listener otherwise `preventDefault`s every wheel event and the
  page stops scrolling.
- The editor is **mounted even when collapsed**: `client.plugin(uri)` is what sends `didOpen`, syncs
  changes and applies graphical edits, so the language server's open document _is_ the CodeMirror instance.
- The toolbox is **hidden in CSS** in an embed (`.hylimo-embedded .toolbox-wrapper`), not switched off:
  `toolboxEnabled` belongs to the one shared server and would turn it off in the tab beside it too.
- **On a page the diagram supplies its own aspect ratio** from `Root.rootBounds` (in the model, available
  before layout), clamped. A card is block flow, so `h-full` resolves against nothing and a height-less
  canvas draws the picture into no pixels.

### 4. `hylimo@1` is its own schema, and its text is its source

It is one text container like `document@1`, but `document@1` means **markdown**, and the platform acts on
it — titles from the first heading, `document.section` rows, embed syntax. Over SyncScript, where `#` is
an operator, that would invent sections from punctuation. The projection comes from the plugin's service
([0036](0036-a-containers-text-is-its-plugins-answer.md)) and is the source itself: classes, operations and messages are all in the text.

### 5. Things the integration must keep doing

- **Four sprotty paths reach for `document`** and are patched in `src/lib/canvas.ts` (sprotty is bundled
  into this plugin, so nothing else is touched): `ViewerOptions.shadowRoot` resolves its host with
  `document.getElementById` (fails two shadow roots down, in an embed — nothing drawn at all); the toolbox
  never appears (`AbstractUIExtension.initialize`); dragging does nothing (`document.elementFromPoint`
  answers with the shadow host); clicking does not focus, so every shortcut is dead.
- **Diagnostics are clipped to the document** (`clipDiagnostics`): LSP writes "to end of file" as line
  2147483647, and `@codemirror/lsp-client` throws a `RangeError` on it, losing every diagnostic.
- **The worker declares `textDocumentSync: Incremental`** (`src/lib/server-worker.ts`), which HyLiMo
  implements but never advertises; without it the client sends no `didChange` and the diagram never moves.
- **Changes sync on every keystroke**, not the client's 500 ms debounce: the server computes graphical
  edits against its own copy, and a stale copy yields edits at moved offsets.
- **Completion documentation is sanitised** (`src/lib/sanitize.ts`): it is read out of the document,
  which is a collaborator's Markdown — trusting it trusts every collaborator with script in the shell's
  origin.
- **Completion labels** (`src/lib/completion.ts`): HyLiMo's `filterText` is dotted (`.class`), and
  CodeMirror matches a one-character query only at a label's start, so the dot is dropped unless the
  replaced range starts with one; the duplicate `detail` is dropped.
- **The source pane does not wrap** (`SourceEditor.vue`): a wrapped SyncScript line loses the indentation
  that says which block it is in. Both scroll directions use the product's `ScrollArea`.
- Selection, marks, tooltips and fold markers are the plugin's own (`selection.ts`, `tooltips.ts`,
  `brackets.ts`, `fold.ts`), because CodeMirror's defaults assume a line height, a theme flag this editor
  does not set, and glyph fold arrows. **A tooltip that hosts another tooltip cannot clip itself**
  (`overflow: hidden` on the completion menu removes its documentation panel).

### 6. A container type may ship its own glyph

A manifest may carry `iconPaths`: the `d` attributes of an icon on lucide's 24-unit grid, rendered by the
shell with lucide's own attributes. **Path data, not markup**, is the security argument: it lands in a `d`
attribute of an element the shell creates, so no foreign markup is parsed. A container is stamped with its
type's icon name at creation, so "has an icon" is not "somebody chose one"; every place that draws a
container's glyph goes through `containerIcon`. HyLiMo's hexagon-and-lime mark is traced from upstream's
`hylimo.svg`, scaled to lucide's 2–22 live area and inset by one unit so a two-unit stroke lands on the
logo's edge.

## Consequences

- One editor in the product; HyLiMo upgrades are version bumps that bring grammar fixes with them.
- **Undo granularity is Loro's merge interval.** A drag's edits are a frame apart and merge into one step;
  typing immediately before a drag merges with it, and one Ctrl-Z takes back both. That is the known cost,
  smaller than a second undo stack that could disagree with the CRDT.

## History

- 2026-08-27 — CodeMirror with a Monarch interpreter, shared lazy language servers, the diagram as its own embed, `hylimo@1`, `iconPaths` (was ADR 0085).
- 2026-09-06 — The embedded wheel belongs to the page until the diagram is clicked; the original claim that it did not capture the wheel was wrong.
