# 0015 — A drawing is an id-keyed map of elements, and the editor arbitrates

- **Status:** accepted
- **Date:** 2026-08-13

## Context

`Note.md` D14 settles the shape of the Excalidraw integration in one line — "unforked runtime
integration, element-level Loro map" — and §7.4 adds what it has to do: collaborator pointers from the
platform's presence channel, other containers embedded as scene elements, drag-and-drop and upload as
in a document. What it does not settle is the half-dozen decisions that follow from putting a React
application that was written to own its page inside a Vue shell that owns the page.

Three of those are worth writing down, because each has a plausible alternative that is wrong for a
reason that is not obvious until it fails.

## Decision

### The document is a map of elements, and Excalidraw picks the winner

`excalidraw@1` is a Loro map keyed by element id, each key holding one serialised element
(`src/scene.ts`). Not a list — a drawing is a set of independent things, and Excalidraw has carried a
**fractional index** on every element since 0.17, so z-order is a property of the element rather than a
position in a sequence. Two people rearranging the stack write to two keys instead of fighting over one
list.

And not a nested map per element. Loro would merge two concurrent edits of one rectangle field by
field, and the result is a shape nobody drew: this peer's width with that peer's height. Excalidraw
stamps `version` and `versionNonce` on every mutation precisely so that one _whole_ version can be
chosen, and ships `reconcileElements` to choose it — including the rule no generic merge can know, that
the element currently being resized or typed into must not be replaced under the user's hands.

So the division is: **Loro decides what everyone has, Excalidraw decides what everyone sees.** The
binding (`src/binding.ts`) writes the local scene into the map, diffing against the versions it last
stored so that a pointer move costs a string compare and no write; on a remote update it reads the map,
hands both sides to `reconcileElements`, and calls `updateScene`. The echo that would otherwise follow
— `updateScene` fires `onChange`, which is the binding's own input — is closed by refreshing that
version bookkeeping from the document immediately before the update.

Deleted elements stay in the map as tombstones. That is Excalidraw's model (`isDeleted` plus a version
bump), and it is what stops a peer who was offline from resurrecting what somebody else deleted.

### A container on the canvas is an `embeddable` element

Excalidraw already has an element type whose inside is not a drawing — the one that holds a YouTube
video — and it is positioned, scaled, rotated, framed, z-ordered and serialised like every other
element. `renderEmbeddable` replaces its iframe with whatever the host returns, so a container embedded
here is an ordinary element that `ui.embed` mounts a container into: the platform builds the shadow
root, adopts the _embedded_ plugin's styles and checks the permission, and this bundle never learns
what a document is.

The alternative — a custom element type — means teaching the editor to draw, hit-test, resize, export
and serialise it, in a fork. D14 says unforked, and this is most of what that buys.

The element also carries the container's URL in `link`, which is what makes the drawing honest outside
itself: a scene exported to `.excalidraw` still says what it pointed at, and `onLinkOpen` turns a click
into an opened pane rather than a navigation. `customData.noteContainerId` is the exact half, for us.

### Excalidraw is restyled, not reimplemented

The editor draws its entire interface from about two hundred CSS custom properties.
`src/react/theme.css` assigns the twenty-odd that matter to the platform's design tokens, so the
toolbar, the panels, the menus and the dialogs are the product's surfaces, radii, borders and accent —
and follow the theme, because the tokens do. Reimplementing the toolbar was the alternative, and it
would be a fork by another name: every Excalidraw release would be a merge, and the parts nobody
reimplemented (the colour picker, the font picker, the stats panel) would stay foreign.

Two consequences of the same shape:

- **The stylesheet is a constructed sheet this plugin owns**, adopted into both the container's shadow
  root and the document (`src/react/styles.ts`). Excalidraw portals its dialogs and its tooltip to
  `document.body`, where no shadow root's styles reach; without the second adoption they render as
  unstyled lists of buttons in the corner of the window.
- **The fonts ship with the plugin** (`src/react/fonts.ts`, `vite.config.ts`). Excalidraw loads its
  handwriting faces at runtime and falls back to a CDN, which `font-src 'self'` (D4) refuses — so the
  files are copied into the plugin's own assets, pointed at before the library computes its font
  sources, and the CDN fallback is stripped from every `FontFace` before the browser sees it. Nothing
  leaves the page either way; what the stripping buys is a console without a dozen CSP violations in
  it every time a drawing opens, which is indistinguishable from something being broken.

### An embedded drawing is a picture

`full` mode is the editor. `embed` and `sidebar` are the scene rendered to SVG (`DrawingPreview.vue`),
which is also the export projection. A canvas captures the wheel: an editor halfway down a page would
swallow the scroll of the page it is on the moment the pointer crossed it, and offer a toolbar for a
drawing the reader is not editing. The SVG scales to its column, keeps text as text, costs no
interaction, and follows the document — it is redrawn when a peer edits.

## Consequences

**Easy.** Upgrading Excalidraw is a version bump: there is no patched copy, and every integration point
used here is one it documents. A drawing is searchable through its title and readable by the agent
through `toText`; it embeds in a document, exports through the render service, and takes a container
dropped on it with the same gesture and the same shift modifier as everywhere else in the product.

**React is in the page.** One plugin bundles a second framework, as ADR 0004 anticipated. It is bundled
rather than shared, it never crosses the boundary — `mountEditor` takes plain values and returns plain
functions — and the whole of it is `src/react/`. The one rule that is not obvious: **exactly one copy
of React may exist in the bundle.** The plugin asks for the version Excalidraw's own dependency tree
resolves, because two copies produce a null dispatcher and a blank canvas, and the error says nothing
about versions.

**What is not in the document, and deliberately.** The scroll position, the zoom, the selection and the
current tool are per person: the first two live in the view's state (ADR 0013), so a rebuilt pane comes
back where it was, and the rest is presence, which is worthless a second later and would otherwise be
history. What _is_ shared is the canvas colour.

**Images are blobs.** Excalidraw keeps a picture as a base64 data URL in its scene; the document holds
`fileId -> blobId` and the bytes go to object storage through the platform (§3.4), because a megabyte
of base64 in a CRDT is a megabyte every peer holds, re-sends on every reconnect, and keeps forever.

**What is left.** Tombstones accumulate — there is no compaction pass, and one is not worth writing
before a real drawing gets slow. The shape library is hidden, because its shapes are fetched from
excalidraw.com and a plugin may not reach another origin; a library that lives in the platform is the
version of that feature this product can have. A drawing's _words_ are not in the search index: the
server derives a text projection for `document@1` only (`DocumentProjection`), and `toText` is browser
code — which is a platform-wide gap rather than this plugin's.
