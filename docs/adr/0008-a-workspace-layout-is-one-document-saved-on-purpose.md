# 0008 — A workspace's layout is one flat document, saved on purpose and drawn by the shell; what a view is doing lives beside it

- **Status:** accepted
- **Date:** 2026-08-12
- **Revised:** 2026-08-15
- **Absorbs:** 0013, 0019, 0022
- **Related:** [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md), [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md)

## Context

`Note.md` §6.1 and §6.3 ask for a side rail of workspaces (view groups) and, inside each, a VS
Code-style arrangement of split panes holding tabs, persisted per user, server-side. A layout is not
content: it is not shared, has no ACL of its own, nothing queries across it, and it changes constantly —
a divider drag is tens of states a second. It is recursive and it arrives from a browser, so it has to
be validated rather than trusted.

Four questions came out of building it: what the layout is stored as, when it is written, what draws
the pane sizes, and where the state of a view lives when the pane tree rebuilds it. The pane tree is
rendered recursively, so a leaf that becomes a split is a different vnode type at that position and Vue
unmounts the whole subtree — the pane and tab ids survive, every `ref` inside the components does not.
The same happens when a tab is dragged to another pane, when a pane is closed and its sibling promoted,
and when a tab falls out of the pane's live-instance window (`liveInstanceLimit = 6` in
`EditorPane.vue`) and comes back.

## Decision

### 1. The layout is a flat node list in one `jsonb` column

- **One `view_group` row per workspace, `layout jsonb`, keyed by `user_id`.** Every node names its
  `parentId`; children are ordered by their order in the list; a node with a `direction` is a split,
  one without is a pane holding tabs. `size` is a **relative weight among siblings**, not a share.
  Schema and types are in `packages/protocol/src/layout.ts`.
- **No ACL code in the service, and that is not an omission.** A view group belongs to exactly one
  account, so `user_id` in the `where` clause is the whole access question
  (`packages/server/src/shell/view-groups.ts`). What a tab names — a container — is checked by the ACL
  guard when that container is opened. A tab is a bookmark.
- **`validateLayout()` lives in `@note/protocol` and runs on both sides.** The client will not write a
  layout it knows is malformed, and the server will not store one. It checks what zod cannot: unique
  node ids, exactly one root, every parent present, no cycles, no split holding tabs, no tab id used
  twice, every `activeTabId` and the `activeNodeId` resolving.
- **The rail's order uses the same fractional sort keys as container siblings**, and `sort_key` on both
  `container` and `view_group` is `COLLATE "C"`. The keys from `@note/container-model` compare by code
  point (prepending before `a0` yields `Zz`); Postgres's `en_US.utf8` sorts the other way, so without it
  the server's `ORDER BY`, keyset pagination and the client's `compareSiblings` disagree for exactly
  the keys a "move to the front" produces. drizzle-kit does not model collation: the `ALTER`s are the
  hand-written tail of `packages/server/drizzle/0000_init.sql` and **must be re-appended if that
  baseline is ever regenerated**.

A nested JSON tree was rejected because a recursive zod schema is what the response serialiser and the
OpenAPI generator handle worst, and every mutation becomes a search. Normalised `pane`/`tab` tables
were rejected because the only operations are "load the whole layout" and "store the whole layout".

### 2. A layout goes to the server when somebody asks, and at no other time

- **"Save workspace" is the only writer of a layout to the server** (`saveWorkspace` in
  `packages/client/src/state/layout.ts`). It is also what makes a workspace saved: an unsaved one lives
  in this browser alone under a `local-…` id, and saving it is a POST that creates the row. One gesture,
  not "pin" then "save".
- **What is on screen is kept in this browser as a draft.** Every arrangement change is validated and
  written to local storage (`lib/local-view-groups.ts`) on a 600 ms debounce, flushed on `pagehide` and
  on `visibilitychange` to hidden. It is a synchronous write, so there is no `keepalive` and no race
  with the page going away. A reload finds the window as it was left.
- **The server is authoritative about everything except the panes.** `adopt()` keeps this browser's
  draft over a response's layout; name, icon, folder, order and open/closed still go to the server as
  they change. The client holds each saved layout as the server sent it (`savedLayouts`), alongside the
  working one.
- **Closing a saved workspace throws the draft away** and puts the saved arrangement back, with no
  request needed. Opening it again asks for what was kept, and closing is the way out of a working copy
  you did not want. A reload is not a close.
- **There are no empty workspaces.** Closing the last tab closes the workspace, including the last one
  open. The rail's `+` is a place: it shows the start page with nothing behind it, and the first thing
  opened from there creates the workspace it lands in. Saving refuses an empty workspace as a backstop.
- **Last write wins, no merge.** Two browsers can hold different drafts of one saved workspace; whichever
  saves last wins. CLAUDE.md §4.3 forbids conflict-resolution UI, and a pane arrangement is not content
  worth a CRDT.

### 3. The pane tree draws itself

- **Flexbox for the panes, and a divider of ours between them** (`components/layout/LayoutNode.vue`,
  `PaneResizer.vue`). A split is a flex container along its axis; each child gets `flex-grow` from the
  document's weights and `flex-basis: 0`, so a pane's content never gets a say in its width.
- **The document is the only source of a pane's size. Nothing measures the panes and writes back what
  it found**, so a pane whose size nobody changed cannot move.
- **A divider moves exactly its two neighbours.** They trade the offset; the rest of the group is
  untouched.
- **One minimum, `minPaneSize` (96 px in `lib/layout-tree.ts`), bounds both dragging and split zones.**
  A divider will not pull a pane below it, and a pane that cannot give both halves that much is not
  offered a split zone at all — otherwise a window can be divided until the panes are shorter than their
  tab strips, with no way back out.
- **`normalize` is a fixed point.** It rescales a sibling group to sum to a hundred and rounds to a
  thousandth; without the fixed point a row of six drifted by a thousandth on every mutation and the
  arrangement was never equal to itself (`sameArrangement`).

reka's `SplitterGroup` (`@note/ui`'s `resizable`) must not come back for the pane tree. A
`SplitterPanel` hands its group its size and order **once, at mount**; a pane tree changes shape while
the window is up, so both went stale on the first split — neighbouring panes were rescaled and sizes
landed on the wrong panes. Remounting the group to re-register fixes that and rebuilds every editor in
it, losing scroll, selection and undo.

### 4. What a view is doing lives outside its components

- **`packages/client/src/state/view-state.ts` maps a view key to named `Ref`s**, and the next instance
  of a component is handed the same ref: `viewScope(tabViewKey(tabId)).ref("draft", "")`.
- **Keys are views, not containers.** `tab:<id>` for a tab, `pane:<id>` for what a pane shows without
  one (an empty pane's start page). The same document in two panes is two views.
- **Embeds nest under their host** as `tab:<id>/<containerId>` (`nestedViewKey`), so a mail thread in a
  folder's reading pane keeps its own state and loses it with the tab.
- **Plugins get it as `ctx.view`** (`ViewStateApi` in `@note/plugin-api`). A view with no place in the
  layout — an export, a screenshot — gets a `detachedViewScope()` with the same interface.
- **Released with the view, never persisted.** The layout store calls `retainViews` after every
  mutation with every live tab and pane in every group; `MAX_SCOPES = 400` is a backstop. A reload is a
  new session: this is about surviving a re-render, not a restart.

Persisting view state into the layout document was rejected: a half-typed sentence is not something to
store on a server or share between machines.

## Consequences

- The whole layout is read and written at once; every mutation is a lookup and a rewrite of one or two
  nodes. The flat list can express shapes a tree cannot, which is why the validator runs before
  anything is stored — and why the client logs and refuses rather than waiting for the server's 400.
- Reversing the storage is a client change plus one column: nothing outside the shell reads
  `view_group`, and no plugin sees the pane tree. A phone reads the same document without dividing it
  ([0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)).
- A user who wants an arrangement kept has to press "Save workspace". That cost is paid once per
  arrangement worth keeping, and is what makes a saved arrangement mean anything.
- Keyboard resizing is ours to keep working: the divider is a `separator` with `aria-valuenow`, and
  arrow keys move it 16 px, 64 px with Shift — the same steps as `PanelResizer`. Window resizing needs no
  code, because flex weights are proportional.
- The divider ignores pointer events while anything is dragged across the shell. Its hit strip is wider
  than its line and sits above the panes; a tab aimed at a pane's edge to split it used to land on the
  divider, which accepts nothing.
- What a view keeps is a decision each view makes. A `ref` in a component is still lost on a split; if
  it is what the user is doing rather than what the container is, it belongs in the view scope.
- A rebuild is still not free: CodeMirror's undo history, an iframe's loaded document and anything else
  held in a live DOM node go on a split. Mounting every live tab once in a pool and `<Teleport>`ing it
  into its pane would fix that; it was set aside, not ruled out, and view state would still be needed
  afterwards, because the live-instance window and a tab dragged to another workspace tear instances
  down regardless.
- `@note/ui`'s `resizable` stays exported: it is shadcn CLI output, and a form with a fixed set of
  panels is what it is good at.

## History

- 2026-08-12 — Layout stored as one flat `jsonb` document per workspace, validated on both sides,
  written to the server on a 600 ms debounce with `keepalive`; `sort_key` made `COLLATE "C"` (was ADR
  0008).
- 2026-08-13 — View state moved out of components into `state/view-state.ts` and `ctx.view` (was ADR
  0013).
- 2026-08-14 — Server writes only on "Save workspace"; the debounce writes a local draft; no empty
  workspaces; a dot marked a saved workspace whose arrangement differed (was ADR 0019).
- 2026-08-15 — Pane tree drawn with flexbox and `PaneResizer` instead of reka's `SplitterGroup`;
  `normalize` made a fixed point (was ADR 0022).
- 2026-09-22 (undated in the records) — The unsaved-draft dot removed from rail and phone tiles: a
  workspace in use nearly always differs from its saved arrangement, so it said nothing.
