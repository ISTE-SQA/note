# 0201 — A page collects the picture it stops holding

- **Status:** superseded by [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), which absorbed it on 2026-09-26; before that superseded by [ADR 0202](0202-a-page-collects-its-parts-when-the-text-lets-go.md) (2026-09-21)
- **Date:** 2026-09-21
- **Follows:** [ADR 0200](0200-a-pasted-picture-is-a-picture.md) — which made a pasted picture part of
  the page it is on; this is the other half of that sentence
- **Follows:** [ADR 0011](0011-document-sections-are-containers.md) — a document's headings are
  containers, which is why "filed on the page" is a walk rather than a comparison
- **Follows:** [ADR 0123](0123-the-trash-is-a-week-long.md) — the trash, which this uses as a state and
  deliberately does not leave anything in

## Context

Pasting a screenshot into a page makes a file container filed on that page and draws it as part of it
(ADR 0200). Taking it out of the text left the container: a sidebar row for a picture that is on no
page, one per paste, for ever.

Reported 2026-09-21: _"it seems like a pasted image remains in the tree even after I delete it again
from the document"_ — and, asked how it should behave:

> - ctrl + z should restore it (like this would e.g. handle a table)
> - it should not be in the trash if I e.g. then reload the page / do whatever clears the undo redo log

Those two are what make the obvious answer wrong. Deleting the container when the embed leaves the
text is one line, and the removal is an **ordinary edit**: the next thing a person does is press
Ctrl-Z, and what comes back has to be the picture rather than a placeholder where one used to be.
Leaving it in the trash instead is not the answer either — the trash is where a person's own
deletions wait, and nobody deleted this.

## Decision

1. **The trash is the state in between.** The embed leaves the text and the picture goes to the
   trash, which is what takes it out of the tree. The edit is undone, the embed comes back, and the
   picture is restored — **keeping its id**, which is what the restored `!embed[…]` names, and which
   is the reason a delete-and-recreate would not do. The editor goes away and takes its undo history
   with it, and what is still out of the text is purged.

2. **The editor decides _when_, because only it knows the edit is finished.** `collectPictures` in
   `editor-document/src/editor/containers.ts` watches the changed range of each transaction for
   embeds entering and leaving, holds what the platform took, restores on the way back and purges on
   `destroy` and on `pagehide`. The purge request carries `keepalive`, so a reload does not cancel it
   on the way out.

3. **The platform decides _whether_**, over `POST /api/containers/:id/collect` with the page that
   lost the reference. Three of its four conditions a client could check and the fourth it cannot:

   - it is a **picture** — a PDF or an archive filed on a page may be the copy somebody keeps;
   - it is **filed inside the page**, through that page's own derived containers and nothing else, so
     a picture pasted under a heading counts and one that lives in a mail the page quotes does not;
   - **no other page's text names it**, which is the condition only the platform can answer: an embed
     copied onto a second page makes that page a reader, and the page a picture happens to be filed
     under does not get to delete what another page is drawing;
   - and **the page really has stopped naming it**, read from the server's own copy of the document
     rather than taken on trust.

   Anything that fails one of them answers `{ collected: false }`. That is not an error: the caller
   is reporting an edit it was entitled to make, not claiming a right to a deletion.

4. **The claim is checked because being wrong costs a picture somebody is looking at.** The last
   condition was added after a hand-written request took a live picture out of a real document during
   this work. It also decides the shape of the client: the editor waits a beat before reporting, so
   the edit has reached the server, and a removal taken back inside that beat never leaves the tree
   at all.

## Consequences

- **Only pictures, and only ones a page holds.** A table removed from a document still leaves its
  container, as it always has. That is the deliberate limit of this ADR rather than a claim that the
  general case is different: a table has a life of its own — it is `partOfPage`, but it is also the
  thing you embed on a second page — and nothing has asked for it to be swept.
- **It runs while an editor is open.** A picture removed by something that is not this editor — the
  agent, a service, another client — is not collected. The complete answer is the platform sweeping
  what nothing references, on its own schedule, for every type; that is a bigger rule than the
  report, and it would have to solve undo without a client to ask.
- **A crash between the removal and the purge leaves one in the trash**, where it can be restored or
  emptied. Both are recoverable states; neither loses bytes.
- `ContainerApi` gains `collect`, `restore` and `purge`. The first is new surface; the other two were
  routes the shell already had and plugins did not.
