# 0008 — The shell's layout is one flat document per view group

- **Status:** accepted
- **Date:** 2026-08-12

## Context

Milestone 5 owes `Note.md` §6.1 and §6.3: a side rail of view groups, and inside each one a VS
Code-style arrangement of split panes holding tabs, with the state "persisted **per user**
server-side". The milestone's own acceptance criterion is that layouts survive a reload.

That last requirement is what forces a decision. A layout is not content: it is not shared, it has no
ACL of its own, nothing ever queries across it, and it changes constantly — dragging one splitter is
tens of state changes a second, and every tab click is another. It is also not _small_: a pane tree
with tabs is a recursive structure, and it arrives from a browser, so whatever shape it takes has to
be validated rather than trusted.

Three questions had to be answered together: what the layout is stored **as**, where the tree
invariants are **checked**, and how often it is **written**.

## Options

1. **Normalised tables** — `view_group`, `pane`, `tab`, with foreign keys and a `parent_pane_id`.
   Postgres then enforces some of the structure, and a single tab move is a one-row update. But
   nothing ever asks a question _about_ a pane; the only two operations are "load the whole layout"
   and "store the whole layout". Every split becomes a multi-statement transaction to save a join
   nobody performs, and the one invariant this actually buys — referential integrity — is not the one
   that matters (a `parent_pane_id` chain can still be cyclic).
2. **A nested JSON document** — the obvious shape, `{ kind: "split", children: [...] }`. Matches how
   the layout is rendered. But it is recursive, and a recursive zod schema is exactly what the
   response serialiser and the OpenAPI generator handle worst; every mutation (move a tab, split a
   pane, prune an empty one) becomes a search rather than a lookup; and immutable updates deep in a
   tree are where layout engines grow their bugs.
3. **A flat node list in one `jsonb` column** — every node carries its own `parentId`, children are
   ordered by their order in the list, a node with a `direction` is a split and a node without one is
   a pane holding tabs.
4. **Client-only persistence** (localStorage). Cheapest, and wrong: §6.3 says per user, server-side,
   and a layout that does not follow you to a second machine is a layout you rebuild by hand.

## Decision

**Option 3**, with the tree invariants checked by a function shared between both sides.

- One `view_group` row per workspace, `layout jsonb`, keyed by `user_id`. There is no ACL code in the
  service and that is not an omission: a view group belongs to exactly one account, so `user_id` in
  the `where` clause is the whole of the access question. What the layout _names_ — containers — is
  checked when a container is opened, by the one guard that checks everything else. A tab is a
  bookmark; a bookmark to something you may no longer read renders as the placeholder an embed does.
- `validateLayout()` lives in `@note/protocol` and runs on **both** sides: the client will not send a
  layout it knows is malformed, and the server will not store one. What the zod schema cannot express
  is what it checks — exactly one root, every parent present, no cycles, no pane that is both a split
  and a tab holder, no tab id used twice.
- Writes are **debounced** (~600 ms, coalesced per group) and flushed with `keepalive` when the page
  goes away. Dragging a splitter is one request at the end of the drag, not one per frame.

The rail's order uses the same fractional sort keys as container siblings — which turned out to
matter more than expected, see below.

## Consequences

The whole layout is read and written at once. That is the point, and it is also the limit: two tabs of
the same browser open on the same view group will overwrite each other's layout, last write wins,
with no merge. This is deliberate — CLAUDE.md §4.3 forbids conflict-resolution UI, and a pane
arrangement is not content worth a CRDT — but it is a real behaviour, not an oversight: arranging
panes in two windows at once is a thing a person can do, and the second window's arrangement is what
survives.

Every mutation is a lookup and a rewrite of one or two nodes, so the engine's operations are short
enough to read. The cost is that the flat list can express shapes a nested structure could not — which
is precisely why the validator exists and why it runs before anything is stored.

Storing the rail's order as a fractional index exposed a bug that had been latent in the container
tree since Milestone 1: `@note/container-model` generates keys that are compared **by code point**
(prepending before `a0` yields `Zz`), and the database's `en_US.utf8` collation sorts `a0` before
`Zz`. The server's `ORDER BY`, its keyset pagination and the client's `compareSiblings` therefore
disagreed for exactly the keys that a "move to the front" produces. Migration 0005 fixes it at the
column — `sort_key` on both `container` and `view_group` is now `COLLATE "C"` — so a comparison is
byte-ordered wherever it is written, including in queries nobody has written yet. drizzle-kit does not
model collation, so it neither generates nor reverts this; the columns are commented in the schema to
say so.

Reversing any of this is a client change plus one column: the pane tree never leaves the shell, no
plugin can see it, and nothing else in the platform reads `view_group`.
