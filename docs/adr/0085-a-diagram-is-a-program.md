# ADR 0085 — A diagram is a program, and one language server draws every one of them

- **Status:** accepted
- **Date:** 2026-08-27
- **Follows:** [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md) — why a layout the platform does
  not own is projected by the plugin's service and not by a browser
- **Follows:** [ADR 0026](0026-a-shared-ui-library-crosses-into-plugins.md) — the shadow root every plugin
  instance is mounted in, which is what most of the work below is against

## Context

[HyLiMo](https://hylimo.github.io) is a hybrid live modelling tool: a UML diagram is a program in a
language called SyncScript, and the picture is what running it produces. The two are edited from
either end — drag a box and the line that placed it is rewritten; edit the line and the box moves —
so there is no model file beside the source, no export step, and nothing that can drift.

It is published as an npm alpha (`@hylimo/*@3.0.0-alpha.2`), and it is a _toolkit_ rather than a
component: a language server that parses, interprets, lays out and answers LSP requests; a sprotty
canvas that renders the layout and turns gestures into edit protocol messages; and a Monarch grammar
for whoever is doing the highlighting. It has one reference host, the HyLiMo website, and that host
is built on Monaco and VS Code's web API — about 30 MB of editor infrastructure this product has no
other use for, next to a CodeMirror that already edits every document, every table cell and every
chat message in it.

Three questions had to be answered to put it in Note, and each of them had an obvious wrong answer.

## Decisions

### 1. The editor is CodeMirror, with HyLiMo's own grammar interpreted rather than ported

**Chosen:** `@codemirror/lsp-client` for the language-server half, and a small Monarch interpreter
(`plugins/hylimo/src/lib/monarch.ts`) that runs the published `monarchTokenProvider` as a CodeMirror
`StreamParser`.

Monaco was the alternative and it is what the website uses, so it would have worked. It was rejected
on what it costs to keep: a second editor in the page, with its own keymap, its own theme, its own
idea of a scrollbar and its own copy of the CRDT binding problem — for one container type, in a
product whose entire text-editing story is CodeMirror. `@codemirror/lsp-client` is new (it did not
exist when HyLiMo's website was written) and it does the LSP half properly.

Transcribing the grammar was the other obvious move and is the worse one. SyncScript has **no
keywords**: every token is decided structurally, from position — an identifier is a _function_ if a
`(` or a `{` follows it on the same line, a _property_ if a `.` precedes it, an _operator_ if it
follows a complete expression, and a variable otherwise. Three identifier shapes (symbolic,
alphanumeric, backticked) are spelled out as one regex that appears five times with small deliberate
differences. A hand port would be a second grammar to keep equal to the first, and the ways it could
quietly stop being equal are exactly the ways nobody notices. So the grammar stays upstream's and
what was ported is the engine — a subset of Monarch: regex rules, `next`/`switchTo`, `@rematch`,
`@pop`, `include`, and both rule shorthands. A version bump brings grammar fixes with it.

The one place the two models genuinely differ is the newline. Monarch is written with `includeLF`, so
`\n` is a character the rules match and one of them uses it to decide that an expression has ended;
CodeMirror hands a parser one line at a time with no newline in it. The transition is therefore
applied at the _start_ of each line, by matching the rules against a synthetic `"\n"` and keeping only
the state change. That is a translation rather than a special case: the states where a newline changes
nothing — inside a block comment, inside an unterminated string — are the ones whose rules say so, and
they still say so.

### 2. Two language servers, one per page, started by the first diagram that needs one

**Chosen:** exactly what HyLiMo's own design asks for — a _primary_ server holding the documents and
answering the editor, and a _secondary_ doing nothing but layout — shared by every diagram in the
page, and constructed lazily.

The two never address each other. Every `remote/*` message is relayed by the page
(`lib/language-server.ts`), which is also what lets one client serve both. The split is why a diagram
stays interactive while another is being laid out: layouting is a synchronous interpreter run with a
step budget in the millions, and a primary doing it itself would stop answering keystrokes for the
duration.

Sharing is the part that had to be decided rather than inherited. A document with four diagrams
embedded in it would otherwise hold eight workers, each with its own interpreter and its own font
tables, to draw four pictures. The server keys documents, diagrams and clients by URI, so sharing
costs nothing but the routing — and each _mounted view_ gets its own URI, so the same diagram open in
a tab and embedded in the page beside it renders twice, live, instead of the second one being refused.

Lazily, because the overwhelmingly common page has no diagram on it: this plugin is mounted for a
directory listing that happens to contain one. `acquireLanguageServer` counts leases and the last one
released takes the workers down after a minute — long enough that switching tabs, which unmounts one
view and mounts another in the same frame, does not pay for a second startup.

### 3. The diagram is the embed, not a picture of it

**Chosen:** one view, in every render mode, with the source pane collapsed outside a tab.

A drawing embedded in a page is a static picture (`plugin-excalidraw`), because a canvas takes the
wheel and a page with one in it stops scrolling. A HyLiMo diagram is not that shape: it does not pan
on a wheel it was not given, it has a definite size, and what makes it worth having on a page is that
it is live.

> **Corrected 2026-09-06.** The wheel sentence was not true when it was written: upstream's zoom
> listener calls `preventDefault` on every wheel event over the canvas, so an embedded diagram did
> swallow the scroll of the page it was on. The decision stands and now holds: outside a tab the
> wheel is the page's until the picture is clicked, and letting go re-fits it (`DiagramCanvas.vue`,
> `docs/STATUS.md`, 2026-09-06).

The editor is still mounted when it is not shown — the language server's idea of an open document
_is_ the CodeMirror instance, because `client.plugin(uri)` is what sends `didOpen`, what syncs every
change, and what a graphical edit is applied through — so a collapsed source pane is a collapsed pane
and not an absent editor.

What an embed does _not_ get is the toolbox: it is 300px of editing chrome pinned to a corner, which
is right in a tab and covers a third of a card. Dragging an element is the canvas's own, so an
embedded diagram stays live under the pointer; building one is a click on the caption away. It is
hidden in CSS rather than switched off, because `toolboxEnabled` belongs to the one shared server's
configuration and turning it off here would turn it off in the tab beside it.

## Consequences

**Four things reach for `document` inside sprotty and had to be answered** (`lib/canvas.ts`). Sprotty
half knows about shadow DOM, and the half it knows is one level deep. `ViewerOptions.shadowRoot` names
a host it resolves with `document.getElementById`, which works in a tab and cannot work in an embed:
a plugin inside another plugin is two boundaries down, and the document cannot see into the first. So
nothing was drawn at all in the one place this feature was built for, and all that reached the console
was sprotty's own `element not in DOM` at a log level nothing turns on. The other three fail silently
and differently — the toolbox never appears (`AbstractUIExtension.initialize`), dragging an element
does nothing (`document.elementFromPoint` answers with the shadow _host_ by specification), and
clicking the canvas does not focus it, so every keyboard shortcut in the diagram is dead. Three are
instance methods that are replaced; the fourth is a listener. Sprotty is bundled into this plugin, so
nothing outside these containers is touched.

**A diagnostic had to be clipped to the document it is about** (`clipDiagnostics`). "To the end of the
file" is written in LSP as a position past the end of it — HyLiMo reports "no diagram returned" over a
range ending at line 2147483647, which is both idiomatic and, by the specification, the client's job
to clamp. `@codemirror/lsp-client` asks CodeMirror for line 2147483648 instead, and the `RangeError`
takes the whole notification with it: no mistake is ever underlined, and one exception is thrown per
keystroke on a document that does not parse yet, which is every document while it is being written.
The picture goes on drawing throughout — layouting is the other server's job — which is why only a
browser could find it.

**On a page, the diagram supplies its own height.** A card is a block in a paragraph flow and takes the
height of what is in it, so a view asking for `h-full` there resolves against nothing, the card
collapses to its caption, and a canvas with no height fits the picture into no pixels: drawn, and
invisible. The layout engine already knows how big the diagram is (`Root.rootBounds`, in the model
rather than in the rendered SVG, so it is available before the element has a box), and that is handed
up as an **aspect ratio** rather than a height — how wide the card is remains the page's business, and
a ratio is the one claim about size that stays true at any width. Clamped at both ends, because a
ratio is not a promise about scale.

**The server had to be told to declare a capability it already implements.** HyLiMo's `LanguageServer`
advertises formatting and completion and syncs documents through `TextDocuments`, which handles
incremental changes — but never says so, because the clients it was written for send changes
regardless. `@codemirror/lsp-client` is stricter and correctly so: with no `textDocumentSync` in the
initialize result it sends no `didChange` at all, which is a diagram that renders the text as it was
when the tab opened and then never moves. The worker subclasses the server and declares
`TextDocumentSyncKind.Incremental`; patching the message in the relay would have been the same lie
told somewhere it could not be read.

**Changes are synced on every keystroke, not on the client's 500 ms debounce.** The server holds its
own copy of the text and computes graphical edits against it, so a debounced client hands it a
document it has not seen the last keystroke of — and the edit it sends back names offsets that have
moved.

**Completion documentation is sanitized** (`lib/sanitize.ts`). In most LSP deployments the server is a
compiler you installed; here the documentation a completion carries is read out of the document being
edited, which in a product where documents are shared makes it somebody else's Markdown. Trusting it
would mean trusting every collaborator with script execution in the shell's origin.

**`hylimo@1` is its own schema, not `document@1`.** It is also one text container with one string in
it, but `document@1` means _markdown_ and the platform acts on that meaning — deriving a title from
the first heading, splitting the text into `document.section` containers, reading embed syntax out of
it. Over SyncScript, where `#` is an ordinary operator character, that would invent sections from
punctuation. So the projection comes from this plugin's service instead (ADR 0036), and it is the
**source**: a HyLiMo diagram _is_ its program, so the classes, the operations and the order of the
messages are all in the text, structured, and search matching `getItems` is search matching what
somebody wrote.

**A container type may now ship its own glyph, and this is the first one to.** Lucide has sixteen
hundred icons and none of them is somebody else's product, so a type whose identity _is_ a mark could
only pick the nearest generic shape — `shapes`, here, which is also what a drawing might pick. A
manifest may instead carry `iconPaths`: the `d` attributes of an icon drawn on lucide's own grid,
which the shell renders with lucide's own attributes so that it sits in a sidebar column at the same
weight as everything around it. **Path data and not markup** is the whole of the security argument:
what a plugin supplies ends up inside a `d` attribute of an element the shell creates, so there is
nothing for a script or a `<style>` to arrive in, and no foreign markup is ever parsed.

Two things about _when_ it applies were not obvious. A container is stamped with its type's icon name
when it is created, so "this container has an icon" is not "somebody chose an icon for this
container" — read as a choice, the drawing would never appear on anything. And the four places that
resolved a container's glyph by hand now all go through `containerIcon`, which is what the comment on
that function had always claimed: a container has one glyph wherever it is drawn.

HyLiMo's own mark is a rounded hexagon with a cut **lime** in it — the fruit is the name. It is traced
rather than approximated: every path in their `hylimo.svg` was sampled with `getPointAtLength` and
least-squares circles fitted to the lime's rind and pith, which in the logo's own 128px viewport gives
a hexagon of half-width 64 about (64, 64), a rind of radius 35.74 about (63.32, 64.46) and a cut edge
at 24° whose perpendicular distance from that centre is 20.99 — a little more than a half, which is
why the lime looks the way it does. One scale factor carries all of it onto the 24-unit grid, and
that factor is the largest the grid allows: lucide's live area is the 20×20 square from 2 to 22 —
measured, not assumed, since 833 of the 1760 icons stop at exactly x = 2 and 849 at exactly x = 22 —
so the hexagon grows until its widest point lands on both. Its widest point is the middle of a
rounded corner and not the vertex that corner replaces, and width binds before height does, a
flat-topped hexagon being only `cos 30°` as tall as it is wide: the drawing is 20 × 18.7, which is
as big as it gets without leaving the grid or bending the hexagon out of true.

The one thing a trace must have done to it is the **inset**: every line in a logo is the edge of a
filled shape and every line in a lucide icon is the centre of a two-unit stroke, so each outline moves
one unit along its inward normal — the hexagon by `1 / cos 30°` on its circumradius — and the drawn
edge then lands where the logo's edge is instead of a unit outside it. The one thing left out is the
pith line: it runs 13% of the radius inside the rind, which at this size is half a stroke, and two
strokes half a stroke apart are one thick line. The three segment lines say the same thing and
survive being drawn.

**HyLiMo's completions need two things done to them before CodeMirror will show them**, and both
come from one field. Every item carries `filterText: ".toString"` — dotted, because the same list
serves `person.toS`, where the range being replaced starts at the dot — and `@codemirror/lsp-client`
uses `filterText` as the option's `label`, which is the string the menu filters on. CodeMirror's
fuzzy matcher has one special case, that a **single-character query matches only at the start of a
label**, so `c` against `.class` matched nothing: the server's ninety-odd answers were fetched and
then filtered away, which looked like a menu that needed two letters and like Ctrl-Space doing
nothing. The dot now comes off unless the replaced range starts with one. The same field's `detail`
repeats the label for every item, and is dropped for the same reason it was ever noticed — the menu
read `classclass`.

**The selection is drawn by this plugin, and the reason is arithmetic rather than taste.** CodeMirror
builds its selection rectangles from `coordsAtPos` — caret coordinates, which are the font's ascent
and descent — so on a 1.6 line height a selected word is a 16px stripe inside a 21.8px line, next to
a current-line highlight that is the whole line. No stylesheet reaches it: the height is in the
element's `style` attribute, and it does not move when the line height does. `lib/selection.ts` draws
the rectangles in a `layer()` of its own, taking the horizontal extent from the same `coordsAtPos`
and the vertical extent from the line block, and hides CodeMirror's; `drawSelection` stays because
the cursor layer is the other half of it. The current line is then highlighted only while nothing is
selected — a selection already says where the caret is, and two highlights disagreeing about it is
what the second one looks like.

**An inline mark is the height of the text, and every highlight in this editor had to be told
otherwise.** A mark decoration is an inline box, so the marks on the other occurrences of a selected
word and on the bracket pair the caret sits between came out 16px tall beside a 21.8px line — the same
mismatch as the selection, from a different cause and with a different fix: `padding-block` paints
outside an inline box without taking part in layout, so half the leading either side puts them on the
line's own edges. The bracket pair needed its colour as well; `bracketMatching`'s base theme is one
hard-coded teal (`#328c8252`) belonging to no theme this product has, and beating it takes a selector
of equal specificity — `&.cm-focused .cm-matchingBracket`, which is exactly what upstream writes.

**A line's background is not the line's text.** CodeMirror insets a line's text with a padding on the
`.cm-line` block itself, so a background painted there starts six pixels to the left of column 0 —
which is where the outermost indentation guide is drawn, running down the lines above and below. The
current-line band poked out to the left of a vertical rule it should have been flush with, and six
pixels with something to compare them against read as the highlight being adrift. The band is a hard
stop in a gradient at the same inset now, so nothing about the caret, the layout or the guides moves;
moving the padding onto `.cm-content` instead would have taken the guides with it, since the markers
package positions them from the line's own padding box.

**Every tooltip in the editor is drawn on one card, and CodeMirror's own light/dark flag is why.**
`@codemirror/view` paints `.cm-tooltip` from `&light` and `&dark` — its theme's flag, which this
editor never sets, taking the shell's custom properties instead — so the light branch always won and
a diagnostic over a dark diagram was white text on a near-white card. `lib/tooltips.ts` paints it
once for all of them. Two selectors are worth remembering from it: `.cm-tooltip-lint` is the `<ul>`
_inside_ the card rather than the card, so `.cm-tooltip.cm-tooltip-lint` has no subject at all; and
`&light .cm-tooltip` counts two classes on the editor, so a plain `.cm-tooltip` in a theme loses to
the base theme it means to override.

**The documentation panel was clipped by the menu's own rounded corners.** It is a _child_ of the
completion tooltip placed at `left: 100%`, so an `overflow: hidden` put there to keep the list inside
the radius removed the second panel entirely — present in the DOM at its full size, painted nowhere.
Worth stating as a rule: a tooltip that hosts another tooltip cannot clip itself. (CodeMirror already
positions tooltips `fixed` by default, so nothing was needed to get the panel out of the pane.)

**The source pane scrolls sideways rather than wrapping**, and three things follow from it. A wrapped
line of prose is still one thought; a wrapped line of SyncScript loses the indentation that said which
`{ }` it was inside, and the guides down each level then point at a line starting halfway across the
pane. So `lineWrapping` is off, and both directions are the product's own `ScrollArea` rather than
CodeMirror's — the vertical one already was. The line numbers, being `position: sticky`, needed an
**opaque** background the moment anything could pass under them; and they keep their grip to the end
of the longest line only because the editor's box grows with the text (reka's viewport wrapper is a
shrink-to-fit `display: table`) instead of stopping at the pane's width. The fold arrows became
**boxes** in the same pass: CodeMirror's are the characters `⌄` and `›`, and a character sits on
the text baseline, so in a cell as tall as the line the open one lands along the bottom of it. They
are lucide's chevrons now, centred in a target wide enough to hit without aiming. The current line is
marked the way Monaco marks it — a brighter number rather than a tinted cell — and its indentation
guide had to be lifted out of `z-index: -1`, where the markers package puts it, to stop the line's own
highlight painting over the guide for the level you are in.

**Undo granularity is the CRDT's merge interval.** HyLiMo's own editors suppress Monaco's undo stops
for the length of a drag; Loro's undo manager merges consecutive commits from this peer instead, and a
drag's edits are one animation frame apart, so a drag is one step without being told to. What the
interval cannot separate is a drag from typing immediately before it: the two merge, and one Ctrl-Z
takes back both. That is the known cost, and a smaller one than a second undo stack that could
disagree with the CRDT's about whose edit was whose.
