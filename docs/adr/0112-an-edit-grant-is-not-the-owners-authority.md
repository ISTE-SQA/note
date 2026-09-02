# 0112 — An `edit` grant is not the owner's authority

- **Status:** accepted
- **Date:** 2026-09-02
- **Amends:** [0037](0037-a-workflow-is-a-graph-over-the-same-operations.md) (a run's principal),
  [0040](0040-the-containment-tree-is-a-movable-tree.md) (what the reconciler believes),
  [0041](0041-the-local-copy.md) and [0061](0061-the-local-copy-is-a-database.md) (whose copy it is)
- **Follows:** [0035](0035-what-the-agent-may-do.md) (the agent acts as its caller)

## Context

A security review on 2026-09-02 held the platform to three invariants: nobody registers without an
administrator, nothing is readable without signing in, and a person reads only their own content or
what was shared with them. The first two held. The third held for everything unshared and broke in two
places the moment anything was shared at `edit` — and a third place on the desktop, where "the local
copy" had no notion of _whose_ copy it was.

All three had the same shape: something that was one person's authority — the owner's place in the
tree, the owner's reach, the account's copy — was reachable through a credential that was never meant
to carry it.

**The tree document.** Since [0040](0040-the-containment-tree-is-a-movable-tree.md) the containment tree is a
Loro movable tree, one document per ACL root, and a peer with `edit` on that root may push updates.
`TreeService.reconcile` wrote whatever parent each node named straight into `parent_id`. The REST
`move` requires `admin` to carry a container out of its governing chain
(`ContainerService.assertMayReparent`), because re-parenting is a sharing decision; the document path
asked nothing. So a collaborator could add a node naming a folder _they_ own, move the owner's
document under it, and be `admin` on it by the ordinary walk — then share it onward with
`PUT /acl`. A plugin service could reach the same code through `PUT /api/containers/:id/crdt` with
`kind: "tree"`.

**The workflow run.** `POST /api/workflows/:id/runs` needed `edit` on the workflow and started the run
as the **owner**, deliberately: the argument was that a graph's authority should be one person's and
readable off the canvas. But editing the graph also needs only `edit`, so anybody the workflow was
shared with could name any of the owner's containers in a `read` node, press Run, and read the text
back out of the run history — or put a write operation in and change the owner's tree.

**The desktop copy.** `local/store.sqlite` and `local/index.pglite` were cleared only when the server
address changed. `Session.signOut()` existed and nothing called it. So a second account signing in on
the same installation was handed the first account's cached responses, documents and search index,
and the local sync gateway answered a `subscribe` from the local document before the server had said
whether this account may read it.

## Decision

**A grant confers the level it names, on the things it names, and nothing else.** Three consequences:

1. **The reconciler checks a placement before it believes it.** A node's parent is written into the
   columns only when the parent is a row in the same region, is not in the trash, and would take the
   child under the containment rule — the same three questions `create` and `move` ask. A placement
   that fails is reverted in the document to what the columns say, and a node naming a container that
   has a row in another region is detached. A node naming a container with no row at all is still
   left alone: that is what an offline peer's create looks like before its row arrives, and deleting
   it would be the server erasing an edit it merely received out of order. The service route no
   longer accepts `kind: "tree"` at all; no plugin ever used it, and a service that wants a container
   elsewhere has `POST /move`.

2. **A run acts as the person who started it.** The manual route passes the caller's id; the runner
   was already indifferent to whose id it was handed. A triggered run — a schedule, a mail arriving, a
   container changing — still acts as the owner, because nobody pressed anything and the owner is who
   wrote `enabled: true` into the graph. This is the rule the agent has always followed
   ([0035](0035-what-the-agent-may-do.md)): a tool runs with its caller's ACL, never with
   a credential of its own. What is given up is the sentence "the same picture always does the same
   thing"; what is kept is that nobody's `edit` grant is anybody else's read.

3. **The local copy belongs to an account.** It lives under `local/accounts/<user id>/` and is opened
   for the account the session belongs to — at launch when one is remembered, at sign-in otherwise —
   and swapped when a different account signs in. **Nothing is deleted.** The previous account's copy
   stays on the disk, closed, so it is still a backup for whoever it belongs to; the settings dialog
   says whose copy is open and how many others the machine holds. A copy made before this ADR is
   adopted by the first account that signs in after it, because it was that account's all along.

## What this does not do

- It does not re-seal the copy per account. The store's key is the installation's, under the OS
  keyring; two accounts on one OS login share it. The boundary this draws is _which files the app
  opens_, which is the boundary the review found missing. A per-account key would be a small change
  on top of this, at the cost of a re-seal of every existing copy, and is not made here.
- It does not change who may read a workflow's run history (`view` on the workflow). With runs acting
  as their starter, the history holds what the starter could read, which a viewer of the same
  workflow may not always be able to. That is now a question about sharing a workflow, not about
  laundering the owner's authority, and it is left for the day a sharing dialog exists.

## Consequences

- `tree.integration.test.ts` has the attack written down: a peer hangs a foreign folder in the
  document and moves the owner's page under it, and the columns must not move. `workflows` has the
  same for a run started by somebody with `edit`.
- A stray placement now costs a second settle: the revert is a write, the write is an update, and the
  update settles. That is one extra pass over a document that was just edited adversarially, and
  nothing on the ordinary path.
- The `note:offline` IPC answer gains `account` and `others`. Both are optional for ever, as every
  field added to an IPC answer is (CLAUDE.md, "Releasing the desktop app").
