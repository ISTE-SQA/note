# 0118 — Inheritance does not break

- **Status:** superseded by [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-05
- **Follows:** [0116](0116-a-share-is-the-owners-to-give.md) (a share is the owner's to give)
- **Amends:** [0040](0040-the-containment-tree-is-a-movable-tree.md) (the document boundary is the
  root, not the ACL root)

## Context

`container.inherit_acl` has existed since the first migration. Set to `false` it stopped the
permission walk climbing past a container: grants on the folders above no longer reached it, and its
own grants became the complete set. It was the mechanism for a private pocket inside a shared
folder — the exception every file system with inheritance offers.

Three things were true about it on 2026-09-05, when it was removed.

**Nothing could set it.** `PUT /api/containers/:id/acl` accepted an `inherit` field and
`SharingService.setInherit` enforced that only the owner could send it, but no caller ever did.
`packages/client` had one method for that route and it sent grants alone; the sharing dialog read the
inherited grants and offered no control over them. The flag was reachable from `curl` and from three
integration tests, and from nothing a person could press. On the development instance, 92,593
containers, none of them with it set.

**Nothing said when it was set.** A folder's dialog says "everything inside this is shared too",
and a break made that false with no marker on the parent, no count, and nothing on the row. The
recipient would see a hole; the owner would see a folder they believed they had shared whole. Making
it honest meant a new question for the server to answer and a new thing for the dialog to say, for a
case nobody had yet had.

**It was the one construct that made the tree lie.** Ownership follows the tree, the sidebar _is_ the
tree, every ACL walk climbs it, and ADR 0040 made the tree document's boundary the ACL root precisely
because a break had to be able to hide a subtree's shape. The break was the only way for "where a
thing is" and "who can see it" to disagree.

## Decision

**A grant reaches everything under the container it is attached to, and nothing stops it.** Something
that should not be shared is not put in a shared folder. The remedy for a private pocket is to move
it out, which the product already supports and which leaves the tree telling the truth about access.

`inherit_acl` is dropped from `container`, folded out of `drizzle/0000_init.sql` rather than removed
by a second migration, and with it:

- the `where chain.inherit_acl` stop condition in all five recursive walks in `AclService`
  (`resolve`, `listInheritedGrants`, `sharedWithUser`, `filterReadable`, and the region query in
  `TreeService`);
- `AclService.setInherit`, `onInheritChanged`, `SharingService.setInherit`, `TreeService.resplit`,
  and the `inherit` field of both ACL DTOs;
- `AclService.aclRootOf`. What is left of it is `TreeService.rootOf`, which is not a walk at all:
  with no break, the ACL root of a container is the root of its tree, which `container.root_id`
  already denormalises and `ContainerService.move` already maintains.

## Consequences

- **One tree document per account.** ADR 0040's boundary is now simply the root: an account has one
  private root (`ensureUserRoot`), so a tree document covers the whole of one person's tree. A
  subscriber to it is answered by one permission question, exactly as before — it is the same
  argument with the exception removed.
- **A move inside one tree needs no `admin`.** `assertMayReparent` used to require it when a move
  carried a container out of the chain that governed it. With one root per account and no break,
  every move that passes the cross-tree refusal (ADR 0116) is a move within one set of grants, so
  the requirement had nothing left to protect and is gone. The cross-tree refusal is the whole rule.
- **A child of a readable container is readable.** `ContainerService.children` still filters by
  resolved permission and `AclService.filterReadable` still exists; both are now answering a question
  whose answer within one owner's tree is always yes. They are kept as the guard rather than as a
  case — search, which asks about ids from every account on the instance, is where the filtering
  still does work.
- **Two tests were deleted rather than rewritten**, because their subject was the break: the listing
  that omitted an unreadable child, and the search that stopped at a sealed document. Neither case
  can now be constructed.
- If a private pocket inside a shared folder is ever wanted again, this is the ADR to supersede, and
  the shape to reach for is an exclusion per person on the inherited row — not a flag on the
  container — together with the marker on the parent that this one never had.
