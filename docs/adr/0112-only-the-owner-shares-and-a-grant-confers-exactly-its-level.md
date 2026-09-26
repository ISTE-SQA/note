# 0112 — Only the owner shares, a grant confers exactly the level it names, and nothing crosses between two people's trees

- **Status:** accepted
- **Date:** 2026-09-02
- **Revised:** 2026-09-05
- **Absorbs:** 0116, 0117, 0118
- **Related:** [0003](0003-the-containment-tree-is-a-movable-tree.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)

## Context

The platform is held to three invariants: **nobody registers without an administrator, nothing is
readable without signing in, and a person reads only their own content or what was shared with them**.
`Note.md` §3.5 describes sharing — levels, inheritance down the containment tree — and `AclService`
enforces it as the one guard.

The third invariant held for everything unshared, and broke wherever a grant could reach a person's
_authority_ rather than their _content_. Each hole had the same shape — something that was one person's
(their place in the tree, their reach, their credential, their copy) reachable through a credential never
meant to carry it:

- **The tree document** (a Loro movable tree, [0003](0003-the-containment-tree-is-a-movable-tree.md)) let a peer with `edit` hang the owner's
  page under a folder of their own and become `admin` on it by the ordinary walk, then share it on.
- **A manually started workflow run acted as the owner**, so anybody the graph was shared with at `edit`
  could name any of the owner's containers in a `read` node and read the run history.
- **`PUT /acl` required `admin`**, which a grant can confer, so a share could be passed on indefinitely.
- **A collaborator's page in a shared folder was owned by the collaborator**, so the owner could not share
  the folder and have it follow, and the collaborator had acquired authority over part of it.
- **The text walk followed a link with the link-maker's eyes**: a link planted in a shared folder to a
  page shared with the planter alone returned that page's text to the folder's owner, and kept doing so
  after the share was withdrawn.
- **`edit` on an account was `edit` on where its password goes**: patching `host` or `url` left the
  credential attached, and the mirror delivered it to the new server on its next pass.
- **The desktop copy was the installation's**, so a second account signing in was handed the first
  account's cached responses, documents and search index.
- **`inherit_acl = false`** broke inheritance, and was the one construct that let "where a thing is" and
  "who can see it" disagree. Nothing could set it and nothing said when it was set.

## Decision

**A grant confers the level it names, on the things it names, and nothing else.** Everything below is
that sentence applied.

### 1. A share is the owner's to give

- **Grants are made and withdrawn only by the container's owner** — not by an `admin` grantee, not by a
  platform administrator, whose role governs accounts and plugins and never content.
  `SharingService.share` (`packages/server/src/containers/sharing.ts`) holds the rule; `PUT
/api/containers/:id/acl` goes through it and replaces the grant list whole.
- **A share is `view` or `edit`** (`shareableLevels`), validated in `setAclRequestSchema` at the edge.
  `admin` is never grantable: it read as "let them run this folder" and meant delete and reparent, which
  are ownership's. The ladder is `view`, `edit`, `admin`; `admin` is what `AclService` answers for an
  owner — ownership anywhere on the chain — and grant rows written before this that name it are still
  read back, enforced, and shown by the dialog as what they are.
- A grant to the owner, a person named twice, an unknown or disabled person, or any grant on a projected
  type (a document's section — share the document) is refused.
- **The recipient's one write is leaving.** `DELETE /api/containers/:id/acl/me` removes the caller's own
  grants on that container, which can only narrow what they reach, so it needs no level. The answer says
  whether an ancestor still shares it. The owner cannot leave their own container.
- **Who else can see a thing is part of reading it.** `GET /api/containers/:id/sharing` — the owner, who
  reaches it, where each inherited grant comes from, whether you may change it — is readable at `view`,
  except that an ancestor's _title_ is filled in only if the caller can read that ancestor. `GET
/api/containers/:id/acl` (the raw rows) needs `admin`.
- **The sidebar has two listings it cannot get by descending**: `GET /api/containers/shares` — the
  **topmost** container of each thing shared with this account, plus what it has shared — and `GET
/api/users`, a name and address per non-disabled account, to anybody signed in. A product with sharing
  has a directory whether it admits it or not; the alternative is people sending each other links.

### 2. Ownership follows the tree, and never moves

- **A container belongs to the owner of its parent**, whoever created it — a person, a plugin service, an
  offline peer's reconciled node (`ContainerService.create`). A subtree has exactly one owner, always, and
  `copy` gets the rule by going through `create`.
- **Nothing moves between two people's trees.** A move that would change a container's owner is refused,
  both ways, for everybody (`assertMayReparent`). Dragging something out of a shared folder into your own
  tree leaves a **link** instead.
- **Inheritance does not break.** A grant reaches everything under the container it is attached to — a
  series' exceptions are shared with it by living under it ([0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md)).
  `inherit_acl` is gone from the schema, and with it the stop condition in every recursive walk. Something
  that should not be shared is not put in a shared folder; the remedy is to move it out. So the ACL root is
  the tree's root (`container.root_id`): **one tree document per account**, and a move within one tree
  needs no `admin` — the cross-tree refusal is the whole rule.

### 3. The tree document's placements are checked before they are believed

`TreeService.reconcile` writes a node's parent into the columns only when the parent is a row in the same
region, not in the trash, and would take the child under the containment rule — the questions `create`
and `move` ask. A failing placement is **reverted in the document** to what the columns say; a node naming
a container with a row in another region is detached. A node naming a container with **no row at all** is
left alone: that is an offline peer's create arriving before its row, and deleting it would erase an edit
received out of order. A plugin service may write only the `content` document (`PUT
/api/containers/:id/crdt` accepts no `kind: "tree"`); a place in the tree changes through create, move
and delete.

### 4. A run and a tool act as the person who started them

The manual `POST /api/workflows/:id/runs` (needs `edit`) runs as the caller. A **triggered** run — a
schedule, a mail arriving, a container changing — acts as the owner, because nobody pressed anything and
the owner wrote `enabled: true` ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)). The agent has always followed the same rule
([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)): a tool runs with its caller's ACL, never a credential of its own.

### 5. A link is read with the reader's eyes

When the text walk (`packages/server/src/containers/text.ts`) reaches a link, it asks `AclService.resolve`
whether **the person the walk belongs to** may read the target, and follows it only then; otherwise the
link reads as its own title, as a link with no target does. The indexer and a service's read walk as the
container's owner ([0036](0036-a-containers-text-is-its-plugins-answer.md)); a person walks as themselves. **Revoking a grant revokes every link to
it, for everybody, at once.** A link's _title_ in a listing is still the target's, for anybody who can see
the link: a title is a name, the text is the thing.

### 6. An account's configuration and credential are its owner's

For a container type that declares `secrets`, **`config` and the secrets are written by the owner or by
the plugin's own service, and by nobody a grant names** (`ContainerService.assertMayConfigure`; `PUT
/api/containers/:id/secrets` via `requireMayConfigure`). A service is exempt because the credential was
given to it — the mirror writes `lastCheckedAt` and refreshed tokens back — and a service has no ACL to be
a grantee of. A type with no secrets is untouched; title, icon and colour stay at `edit` everywhere. The
rule follows what a type declares, not a list; the test writes the list down anyway (`mail-account`,
`mediawiki-site`, `rocketchat-server`) so a change in its reach is visible. What `edit` on a shared
account may do with the owner's credential beyond this is the plugin's to bound — mail refuses expunge to
anybody but the owner ([0164](0164-drafts-and-deletion-reach-the-server.md)).

### 7. The local copy belongs to an account

The desktop copy lives under `local/accounts/<user id>/` and is opened for the session's account — at
launch when one is remembered, at sign-in otherwise — and swapped when a different account signs in.
**Nothing is deleted**: another account's copy stays on disk, closed, as that person's backup; settings say
whose copy is open and how many others the machine holds. A copy from before this was adopted by the
first account to sign in after it.

## Consequences

- `tree.integration.test.ts` holds the tree attack (a foreign folder in the document, the owner's page
  moved under it, the columns must not move); `sharing.integration.test.ts` holds the planted link, the
  refused `url` and password, and a level a share may not carry; the workflow suite holds a run started by
  an `edit` grantee.
- A stray placement costs a second settle: the revert is a write that settles again.
- The text walk costs one more permission resolution per link it follows, bounded at four levels.
- The sidebar's **Configure…** is offered for a credentialed type only to its owner. A collaborator's
  preference stored in a shared account's `config` no longer persists (mail's remembered invitation
  calendar keeps the session's answer).
- An `edit` grantee can still delete a shared account, and change `config` on a type with no credential.
  Both are what `edit` says.
- Sharing a `mediawiki-site` shares its pages, `Media` and files, including rows mirrored later — that is
  inheritance. Sharing one wiki page does not share its pictures, which live under the site's `Media`
  ([0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md)); that is a decision. **Never make an embed readable to whoever can read the embedder**:
  it is §5's link hole in embed form.
- Revocation reaching open windows and connected copies is [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)'s: a narrowing is pushed as
  `unreadable` and copies forget it.
- `search`, which asks about ids from every account, is where `filterReadable` still does work; within one
  owner's tree a child of a readable container is always readable. A private pocket inside a shared folder,
  if ever wanted, means superseding §2 with a per-person exclusion on the inherited row and a marker on the
  parent — not a flag on the container.
- **Open, deliberately:**
  - Run history is readable at `view` on the workflow and holds the node outputs of whatever the starter
    could read, which a viewer may not be able to (security audit 2026-09-07, M10, read half).
  - A triggered run acts as the owner while `enabled` lives in a graph any `edit` grantee may write; an
    `edit` grantee on a shared calendar changes when the owner's reminder workflow fires.
  - The copy is not re-sealed per account: the store's key is the installation's, under the OS keyring, and
    two accounts on one OS login share it. The boundary drawn is which files the app opens.

## History

- 2026-09-02 — A grant is not the owner's authority: tree placements checked, manual runs act as their
  starter, the desktop copy is per account (was ADR 0112).
- 2026-09-04 — Only the owner shares; ownership follows the tree; nothing moves between two people's
  trees; `admin` no longer grantable; leaving a share; the sharing listings (was ADR 0116).
- 2026-09-05 — A link is followed with the reader's eyes; a credentialed account's configuration is the
  owner's (was ADR 0117).
- 2026-09-05 — `inherit_acl` removed; one tree document per account; moves within a tree need no `admin`
  (was ADR 0118).
- 2026-09-05 — `comment` was never grantable; `setAclRequestSchema` narrowed to `shareableLevels` (was
  ADR 0116's amendment).
- (undated in the records) — The `comment` level was removed from `permissionLevels` before 1.0.0; the
  ladder is `view`, `edit`, `admin`.
