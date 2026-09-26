# 0116 — A share is the owner's to give, and ownership does not move

- **Status:** superseded by [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-04
- **Follows:** [0112](0112-an-edit-grant-is-not-the-owners-authority.md) (a grant confers the level it
  names and nothing else)
- **Amends:** [0040](0040-the-containment-tree-is-a-movable-tree.md) (who owns what a peer creates)

## Context

`Note.md` §3.5 has described sharing since the first draft — four levels, inheritance down the
containment tree, an explicit break — and `AclService` has enforced it since Milestone 1.
`PLAN.md` has listed "the sharing dialog" as unbuilt for just as long: `GET`/`PUT /api/containers/:id/acl`
existed, were tested, and **nothing in `packages/client` called either**. So the platform could
express a share and the product could not make one.

Building the dialog turned up three things the model could not answer, none of which is about the
dialog.

**Anybody with `admin` could re-share.** `PUT /acl` required `admin` on the container, which is a
level a _grant_ can confer. So a share could be passed on by whoever received it, indefinitely, and
the person who made it would never learn that it had happened. [0112](0112-an-edit-grant-is-not-the-owners-authority.md)
closed three doors of exactly this shape and did not close this one, because the door is the sharing
route itself and there was no dialog behind it to notice.

**A collaborator's work landed in the owner's tree owned by the collaborator.**
`ContainerService.create` set `owner_id` to the acting user. Sharing a directory at `edit` is a
sentence about a subtree — "this folder and what is in it" — and the moment the collaborator made a
page inside it, that subtree contained a container the folder's owner was not `admin` on. They could
not share the folder and have the page follow. They could not delete their own folder without leaving
a foreign row inside it. And the collaborator, who had been given access to somebody's folder, silently
acquired authority over part of it.

**Moving across trees had no rule of its own.** `assertMayReparent` asked for `admin` to carry a
container out of its governing chain, which was the right instinct aimed at the wrong invariant: it
treats re-parenting as a permission question, when between two people's trees it is an _ownership_
question, and ownership is the one thing no level buys.

## Decision

**Three sentences, and every other rule in the feature follows from them.**

1. **A share is the owner's to give.** Grants on a container are made and withdrawn by whoever owns
   it — not by an `admin` grantee, not by a platform administrator, whose role has never conferred
   anything over content. `SharingService` holds this; `PUT /acl` goes through it.
2. **Ownership follows the tree.** A container belongs to the owner of its parent, whoever created
   it — a person, a plugin service, an offline peer's reconciled node. So a subtree has exactly one
   owner, always, and "share this folder" means the same thing tomorrow as it does today.
3. **Nothing moves between two people's trees.** A move that would change a container's owner is
   refused, in both directions, for everybody. The gesture is not lost: dragging something out of a
   shared folder into your own tree leaves a **link** there, which is what a second name for
   somebody else's thing has always been (§2.3).

What a share may say is narrowed to match. `view`, `comment` and `edit` are offered; `admin` is not.
It was the level that read as "let them run this folder", and it never meant that — it meant delete
and reparent, which are ownership's, so it was the one grade whose name promised something the model
would not do. Rows written before this are still read back and enforced; the dialog shows an `admin`
grant it did not make rather than pretending it is not there.

And the recipient gets exactly one write of their own: **leaving**. `DELETE /api/containers/:id/acl/me`
removes the caller's own grants on one container and can only narrow what they reach, which is why it
needs no ownership and no level. Its answer says whether an ancestor still shares the container, so a
button that "worked" while the row came straight back is not a thing that can happen.

### What the sidebar had to be told

Two listings, because two things the sidebar draws cannot be reached by descending from anywhere it
already knows about:

- `GET /api/containers/shares` — the **topmost** container of each thing shared with this account,
  with its owner, plus the ids of what this account has shared. Topmost is the load-bearing word: a
  grant on a folder and a second on a page inside it are two rows and one share, and listing both puts
  the page in the sidebar twice.
- `GET /api/users` — a name and an address per account, to anybody signed in. A product with sharing
  has a directory whether or not it admits to one; the alternative is a box wanting an exact address,
  which people work around by sending each other links.

`GET /api/containers/:id/sharing` is the dialog's own view: the owner, who reaches it, where each
inherited grant comes from, and whether this account may change any of it. Readable by anybody who can
read the container — knowing who else can see what you are looking at is part of reading it — with one
bound: the _title_ of an ancestor a grant hangs on is filled in only when the caller can read that
ancestor too.

## Consequences

- **A shared subtree stays in its owner's tree document.** Nothing here changes ADR 0040's boundary:
  the document is per ACL root, a share does not break inheritance, and the shell's sidebar is REST
  and `containerChanged` rather than a tree subscription. What a recipient subscribes to is the
  container they were granted, which the one guard already answers for.
- **`copy` inherits the rule for free.** It goes through `create`, so a container copied into a folder
  somebody shared belongs to that folder's owner, which is the same answer as making a new one there.
- A move that used to succeed for an administrator now fails. There was no caller: the only door was
  the sidebar, which offers a link for exactly this case.
- The favourites, the Shared section and the marks in the tree are all drawn from the one overview
  call, so a share made in another window reaches every open sidebar through `aclChanged` — the event
  the ACL write has always emitted, and which until now nothing but the sync hub listened to.

## Amendment, 2026-09-05: `comment` was never offered either

The paragraph above says "`view`, `comment` and `edit` are offered; `admin` is not." Two of those
three were true. `shareableLevels` has been `["view", "edit"]` since this shipped, and the dialog has
never listed `comment`: there are no comments in the product, so the level is a `view` whose holder
has been told it is more. The sharing audit of 2026-09-05 recorded the disagreement (PLAN.md §13.2,
group **D**, item 34) as a documentation fault rather than a behaviour one, and that is what it was —
`SharingService.replaceGrants` has always refused an unshareable level with a 400, and
`sharing.integration.test.ts` › _refuses a level a share may not carry_ has always asserted it for
both `admin` and `comment`.

What changed with the sentence is where that constraint is stated. `setAclRequestSchema` validated
`level` against the whole ladder and left the narrowing to the service, so the wire contract — and
the OpenAPI generated from it — advertised four levels where two are accepted. It is
`z.enum(shareableLevels)` now, which is the same narrowing `subjectType` already had beside it and
for the same reason: a schema that describes more than the service will take is a document that
disagrees with the system. No behaviour moves, and the status code does not either; the refusal is
simply made at the edge rather than three calls in.

Reading is unchanged. `aclGrantSchema` still knows every level, rows written before this are still
read back and enforced, and the dialog still shows an `admin` or `comment` grant it did not make
rather than pretending it is not there.

Both levels remain in `permissionLevels`, and `admin` is not vestigial: it is what `acl.ts` answers
for a container's owner (`row.owns ? "admin" : undefined`), which is why the ladder keeps a rung
above `edit` even though no grant may name it.
