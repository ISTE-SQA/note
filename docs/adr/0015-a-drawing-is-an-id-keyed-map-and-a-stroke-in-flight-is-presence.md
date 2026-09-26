# 0015 — A drawing is an id-keyed map of elements, Excalidraw arbitrates, and a stroke in flight is presence

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-09-06
- **Absorbs:** 0128
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md), [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)

## Context

`Note.md` D14 settles the Excalidraw integration in one line — "unforked runtime integration,
element-level Loro map" — and §7.4 adds collaborator pointers from the presence channel, other containers
as scene elements, and drag-and-drop and upload as in a document. What follows from putting a React app
written to own its page inside a Vue shell that owns the page is a handful of decisions, each with a
plausible alternative that is wrong for a reason not obvious until it fails.

## Decision

### 1. The document is a map of whole elements, and Excalidraw picks the winner

`excalidraw@1` is a Loro map keyed by element id, each key holding **one serialised element**
(`src/lib/scene.ts`).

- **Not a list:** every element carries a fractional `index` (since Excalidraw 0.17), so z-order is a
  property of the element; two people rearranging write two keys.
- **Not a nested map per element:** Loro would merge a concurrent resize field by field into a shape
  nobody drew. Excalidraw stamps `version`/`versionNonce` so one whole version can be chosen, and
  `reconcileElements` chooses it — including never replacing the element under the user's hands.

**Loro decides what everyone has, Excalidraw decides what everyone sees.** The binding (`src/lib/binding.ts`)
writes the local scene into the map, diffing against the versions it last stored so a pointer move costs
a compare and no write; on a remote update it reconciles and calls `updateScene`, refreshing its version
bookkeeping first so the `onChange` echo writes nothing. Deleted elements stay as tombstones
(`isDeleted` plus a version bump), which stops an offline peer resurrecting a deletion.

**The element under the pointer is not written while a gesture is in progress**; it lands once, whole,
when the gesture ends. A map key is last-write-wins with the whole value in each op and the log is
append-only, so writing a freehand stroke every frame stores every intermediate copy (1198 KB against
33 KB for a twenty-second stroke). This is not a tuning decision and is not to be revisited
([0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).

### 2. A stroke being drawn travels on the presence channel

What a colleague sees is a different question from what is stored. The in-flight element is sent on
`presence` — relayed, never persisted, gone with the socket ([0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md)) — the channel that already
carries pointers and selections (`src/lib/presence.ts`).

- The **whole element travels on every frame**, because presence is last-write-wins and someone arriving
  mid-stroke must draw it from one frame. **Past 32 KB** serialised, updates stop and the stroke lands
  whole at the end.
- **A borrowed element is never written by whoever watches it**: `writeElements` takes a `skip` set, and
  peers' in-flight ids are in it. It is shown `locked`, so a watcher cannot grab it and thereby own it.
- **Dropping a borrowed element reconciles against the document**, removing only what the document does
  not have. The CRDT will not re-deliver an element that did not change, so dropping on the presence frame
  alone hid finished strokes whenever "done drawing" arrived after the element itself. The borrowed copy
  is only ever _added_ to what the document says.

**The pattern generalises:** something too expensive to store per frame that somebody is waiting to see —
a resize, a cell being typed into — goes on the channel built for gestures, not into more frequent writes.

### 3. A container on the canvas is an `embeddable` element

Excalidraw's `embeddable` is positioned, scaled, rotated, framed and serialised like any element;
`renderEmbeddable` returns what `ui.embed` mounts, so the platform builds the shadow root, adopts the
embedded plugin's styles and checks permission, and this bundle never learns what a document is.
`validateEmbeddable` accepts only our own containers (`frame-src 'none'`). The element carries the
container's URL in `link` (so an exported `.excalidraw` still says what it pointed at; `onLinkOpen` opens
a pane) and `customData.noteContainerId`. A custom element type would mean a fork.

### 4. Excalidraw is restyled, not reimplemented

- `src/react/theme.css` maps the CSS custom properties that matter to the platform's tokens, so the
  toolbar and dialogs are the product's and follow the theme. Reimplementing the toolbar is a fork by
  another name.
- **The stylesheet is a constructed sheet adopted into both the shadow root and the document**
  (`src/react/styles.ts`): Excalidraw portals dialogs and tooltips to `document.body`, where no shadow
  root's styles reach.
- **Fonts ship with the plugin** (`src/react/fonts.ts`): the CDN fallback is refused by `font-src 'self'`
  and is stripped from every `FontFace`, so the console is not full of CSP violations.
- The shape library is left unwired: its shapes come from excalidraw.com, which a plugin may not reach.
- Loading or saving a scene file is off (`loadScene`, `saveToActiveFile`); the CRDT is the one truth. The
  canvas colour is the plugin's own control, and shared; theme follows the shell.

### 5. Embeds are pictures; images are blobs

`full` mode is the editor. `embed` and `sidebar` render the scene to SVG (`DrawingPreview.vue`), which is
also the export projection: a canvas halfway down a page would swallow its scroll. The SVG keeps text as
text and redraws when a peer edits. Images are `fileId -> blobId` in the document with bytes in object
storage (`src/lib/files.ts`) — a megabyte of base64 in a CRDT is a megabyte every peer holds forever.

## Consequences

- Upgrading Excalidraw is a version bump; every integration point is one it documents.
- **React is in the page**, bundled and confined to `src/react/`; `mountEditor` takes and returns plain
  values. **Exactly one copy of React may exist in the bundle** — the plugin pins the version
  Excalidraw's own tree resolves; two copies give a null dispatcher and a blank canvas with an error that
  says nothing about versions.
- Scroll and zoom are per-person view state (`DrawingView.vue`, `ctx.view`, [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)); selection
  and tool are presence.
- The drawing's words reach search and the assistant through the plugin's service (`service/main.ts`
  answers `container.toText` with text labels, frame names and link targets in z-order — not a
  description of shapes).
- A stroke in flight exists in two forms and the handover is ordered by the network; the add-only
  invariant above is what makes that safe.
- Not built: tombstone compaction — not worth writing before a real drawing gets slow.

## History

- 2026-08-13 — Element map, reconcile arbitration, embeddable containers, restyling, SVG embeds, blob images (was ADR 0015).
- 2026-08-19 — Text projection via the plugin's service replaced "words not in the index" (from ADR 0036).
- 2026-09-06 — The in-flight stroke travels on presence; borrowed elements are skipped and locked (was ADR 0128).
