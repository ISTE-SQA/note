# 0117 — A link is read with the reader's eyes, and an account's configuration is its owner's

- **Status:** superseded by [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-05
- **Follows:** [0116](0116-a-share-is-the-owners-to-give.md) (a share is the owner's to give),
  [0112](0112-an-edit-grant-is-not-the-owners-authority.md) (a grant confers the level it names and
  nothing else)
- **Amends:** [0036](0036-a-containers-text-is-its-plugins-answer.md) (what the text door does with a link),
  [0010](0010-accounts-secrets-and-plugin-services.md) (who may write beside a credential)

## Context

A security audit of sharing on 2026-09-05, the day after ADR 0116 shipped it, held the platform to the
same invariant the 2026-09-02 review did: a person reads only their own content or what was shared with
them, and a grant carries the level it names and nothing else. `SharingService` held. Two doors beside
it did not, and both were confirmed against a real database rather than argued from the code.

**The text door followed a link with the link-maker's eyes.** `ContainerService.linkTarget` checks that
whoever _creates_ a link may read its target, once, at creation. `TextProjectionService.walk` then
followed `link_target_id` with no check at all — the guard on the link itself was taken as a guard on
the target. So a collaborator with `edit` on Olive's shared folder could leave in it a link to a page a
third person had shared with the collaborator alone, and Olive's `GET /text` on the link — which is
what the agent's `read_container`, an export and a workflow's `read` node all call — returned that
page's text. A direct request for the page answered 404. And when the third person took the share
back, the link went on answering: the one check there was had already happened.

**`edit` on an account was `edit` on where its password goes.** A mail account's password is sent to
its `host`; a wiki's to its `url`; a chat server's token to its `url`. All three live in `config`,
which `PATCH /api/containers/:id` changed for anybody with `edit`, and `SecretStore.set` deliberately
leaves a credential that is not mentioned alone — that is what lets the owner change a host without
retyping the password. Together: a collaborator with `edit` on a shared mail account patched `host` to
a server of their own, the password stayed attached, and the mirror delivered it there on its next
pass. `PUT /api/containers/:id/secrets` had the same guard, so the same collaborator could also replace
the credential outright. Neither is what "you may edit this" was ever meant to say, and ADR 0116 had
just made sharing an account at `edit` a thing a dialog offers.

## Decision

**Two sentences, each closing one door.**

1. **A link is read with the reader's eyes.** When the text walk reaches a link, it asks the one guard
   whether _the person this walk belongs to_ may read the target — `AclService.resolve`, for
   `walk.userId` — and follows it only then. A target they may not read reads as the link's own
   title, which is exactly what a link with no target reads as. The check is per walk and per reader:
   the indexer and a service's own read walk as the container's owner, as ADR 0036 already has them
   do, and a person walks as themselves. Revoking a grant therefore revokes every link to it, for
   everybody, at once.

2. **An account's configuration is its owner's, and so is its credential.** For a container type that
   declares `secrets`, `config` and the secrets themselves are written by the container's owner or by
   the plugin's own service, and by nobody a grant names. `ContainerService.update` refuses a
   non-owning user a `config` patch on such a type; `PUT /secrets` refuses them the credential. A
   **service** is exempt because the credential was given to it — the mirror writes `lastCheckedAt`
   and a refreshed token back through the same door, and a service has no ACL to be a grantee of. A
   type with no secrets is untouched: a calendar event's dates and a file's metadata are content, and
   `edit` is what editing content costs. Title, icon and colour stay at `edit` on every type.

The rule is stated by _what the type declares_, not by a list of types, so a plugin that adds a
credential to a type gets the rule with it. The test writes the list down anyway — `mail-account`,
`mediawiki-site`, `rocketchat-server` today — so that a change in the rule's reach is a change
somebody sees.

## What this does not do

- It does not make a link's **title** the reader's. A listing shows a link under its target's title
  (§2.3), for everybody who can see the link, because a folder of links is what a wiki category is
  and a folder of blank rows is not a listing. A title is a name; the text is the thing.
- It does not stop an `edit` grantee from **deleting** a shared account, or from changing settings a
  plugin keeps in `config` on a type that holds no credential. Both are what `edit` says.
- It does not revisit the workflow rule ADR 0112 left open — a triggered run acts as the owner while
  `enabled` lives in a graph any `edit` grantee may write. The audit named it; it is deferred on
  purpose, and the day it is closed is a decision about workflows, not about links or accounts.

## Consequences

- `sharing.integration.test.ts` has both attacks written down: a planted link that must read as a
  title for the folder's owner and stop reading for its maker once the share is withdrawn, and an
  `edit` grantee who is refused a `url` and a password and allowed a title.
- The sidebar's **Configure…** item is offered for a credentialed type only to its owner. The server
  refuses everybody else; the menu just stops offering something that can only fail.
- A collaborator's preference stored on a shared account no longer persists — the mail plugin's
  remembered calendar on a `mail-account`, for one. That code already caught the refusal for a
  `view` reader and keeps the session's answer; it now does the same for `edit`.
- The text walk costs one more permission resolution per link it follows. Links are rare in a walk
  and the walk is bounded at four levels, so this is nothing measurable.
