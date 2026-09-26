# 0202 — A page collects its parts when its text lets go of them

- **Status:** superseded by [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Supersedes:** [ADR 0201](0201-a-page-collects-the-picture-it-stops-holding.md) — the same rule,
  moved off the client and widened from pictures to everything a page holds
- **Follows:** [ADR 0200](0200-a-pasted-picture-is-a-picture.md) — a pasted picture is part of the
  page it is on
- **Follows:** [ADR 0123](0123-the-trash-is-a-week-long.md) — the trash, and in particular what a
  delete with **no subject** already means
- **Follows:** [ADR 0011](0011-document-sections-are-containers.md) — a document's headings are
  containers, which is why "filed on the page" is a walk rather than a comparison

## Context

ADR 0201 made a page take back the picture its text stopped holding, and it worked. It was also,
plainly, a workaround, and the user said so:

> that whole trash thing really sounds like a workaround, make proposals what a clean approach could
> look like here

Three things were wrong with it, and they are separable:

1. **A client decided.** Only an open editor noticed a removal, so a picture taken out by the agent,
   by another device, by a plugin, or by a copy that was offline until a minute ago was never
   collected.
2. **The undo window was an object's lifetime.** "Until this editor is destroyed" is not a duration:
   it cannot be configured, cannot be inspected, and a crash between the removal and the purge leaves
   a stray trash entry.
3. **It was only about pictures**, while the thing it fixes — a row in the sidebar for something that
   is on no page — is about anything a page holds. Asked for next, in the same breath: _"that collect
   on removal stuff should then be for everything embedded"_.

Underneath all three is that the report was being made by the wrong thing. The platform already
watches every document settle and already maintains, in `container_reference`, the answer to "which
pages hold this". An embed leaving a page's text **is** an edge leaving that table.

## Decision

### 1. The projection collects, on the edge

`DocumentProjection.reconcileReferences` already computes, per settle, which reference rows it
inserts and which it deletes. It now reports them, and `collectParts` acts on them:

- an edge **dropped** — the target goes to the trash, if it is a part of this page;
- an edge **added** — the target comes back out of the trash, if it is a part of this page that this
  page put there.

That is the whole mechanism. It runs for whoever made the edit, because it runs where the edit lands
rather than where it was typed.

### 2. Undo needs nothing, because a reference is not a step

Ctrl-Z puts the embed back in the text, the settle puts the edge back in the table, and the edge
coming back is what brings the row back — with its id, which is what the restored `!embed[…]` names.
There is no step to replay, nothing to hold in a client, and nothing that dies with a tab. An undo in
a second window, or on another device, works exactly as well as one in the window that made the edit.

### 3. What makes something a part

Four conditions, and each of them is a guard against deleting something somebody meant to keep:

- **An edge that was dropped.** Being a part is something a page's text _did_, not something a parent
  implies. A container that never had a reference row never has one dropped, so a document somebody
  created under a page from the sidebar can never be reached by this — which is the safety ADR 0201
  bought with a type check, obtained here from the mechanism itself.
- **Filed inside the page**, through that page's own derived containers and nothing else: a picture
  pasted under a heading is filed beneath that heading's section (ADR 0011), and a picture that lives
  in a mail the page quotes belongs to the mail.
- **Named by nothing at all.** An embed copied onto a second page makes that page a reader, and the
  page something is filed under does not get to delete what another page is drawing. This runs after
  the transaction that reconciled the edges, so the page's own rows already say what its text says.
- **Collectable**: a type whose delete can be taken back. Not `derived`, whose existence is somebody
  else's decision; not `deletion: "immediate"`, which leaves nothing to restore; and not one with
  secrets, because a delete destroys those at once and for good (ADR 0123 §2).

Nothing in that list is about pictures. A pasted PDF, a table made on the page, a document embedded
into it and filed under it: all parts, all collected, one rule.

### 4. It is a delete with no subject

`ContainerService.remove` takes `subject: false`, which is the sentence ADR 0123 already writes for a
plugin service's delete: `deleted_by` stays null, the row is in **nobody's trash listing**, and the
retention sweep collects it on the same clock as everything else.

That is the whole lifecycle, and it needed no new column, no new sweep and no new listing filter. The
part is out of the tree the moment the text lets go of it, restorable for as long as the trash keeps
anything, and then gone — without anybody being asked to tidy up after an edit they already made.

`deleted_by` is also the test on the way back: a row a _person_ put in the trash is their delete, and
an embed of it appearing somewhere is not their undo.

### 5. What this deletes

`POST /api/containers/:id/collect` and its schemas; `ContainerApi.collect`, `.restore` and `.purge`;
`collectPictures` and its 1.2-second settle, its `pagehide` listener and the `keepalive` on the purge.
The net change is smaller than what it replaces.

## Consequences

- **The undo window is the retention window** — a week, configurable, the same one everything else in
  the trash has. Longer than an editor's lifetime and, unlike it, a number somebody can read.
- **A crash loses nothing**, because nothing is held anywhere between the edit and the collection.
- **Everything embedded is covered**, including types written after this was, because nothing here
  knows what it is collecting beyond "its delete can be taken back".
- **A part is collected one settle after the text lets go**, rather than 1.2 seconds after a
  keystroke. The row leaves the sidebar on the change frame the delete emits.
- **Moving something into a page does not make it a part**, and moving a part out of a page stops it
  being one. Both fall out of "filed inside, and named by this page's text".
- **This is not a general operation journal.** Undo of a _structural_ edit — a delete in the tree, a
  move, a rename — is still not a thing the platform has. What this shows is that where a structure
  is derived from text, the derivation is the undo; the rest is a stack in the window that did it — [an operation can be taken
  back](../proposals/an-operation-can-be-taken-back.md).
