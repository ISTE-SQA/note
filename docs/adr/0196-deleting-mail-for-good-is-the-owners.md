# 0196 — Deleting mail for good is the account owner's

- **Status:** superseded by [0164](0164-drafts-and-deletion-reach-the-server.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-17
- **Amends:** [0164](0164-drafts-and-deletion-reach-the-server.md) (who may delete for good and empty),
  [0117](0117-a-link-is-read-with-the-readers-eyes.md) (what `edit` on a shared account allows)

## Context

ADR 0164 made Delete, Junk, Not junk and Empty server operations. They are RPC actions with no
manifest entry, so the platform charges each the default `edit` and forwards it to the mail service,
which runs it on the account owner's IMAP credential whoever asked. ADR 0117 decided that an `edit`
grantee on a shared account may send mail as the owner, and closed the door to the credential and the
host; nobody decided what a grantee may destroy.

The security review of 2026-09-17 (M2) found the answer was "everything". Delete on a mail already in
Trash, or on a server with no `\Trash` mailbox, is an IMAP expunge, and Empty expunges the whole of
Trash or Junk. Both happen on the owner's server, past the server's trash and past this platform's,
where no restore reaches. A person someone shared a mailbox with to help with it could wipe it.

## Decision

**A mail deleted for good, and a folder emptied, is the account owner's to delete.** The mail service
compares the user the platform names in the RPC envelope with the account container's `ownerId`, read
from the platform, and refuses both expunging branches to anybody else:

- `trash` refuses the whole call, before anything moves, when any mail in it would be deleted rather
  than moved: it is in Trash already, or the server has no Trash. A grantee's Delete of a mail in the
  Inbox is still a move to Trash.
- `emptyFolder` refuses anybody but the owner.
- A call that names no user is not the owner's.
- Junk, Not junk and `saveDraft` stay at `edit`: each moves or replaces mail and destroys none of
  another person's.

Every move and every Empty is logged with the acting user beside the account, because the upstream
server's own log only ever names the owner.

**The actions stay undeclared.** Declaring them in the manifest would say `edit` out loud and change no
answer, because undeclared already costs `edit`, and a declared action is drawn in the sidebar's
context menu: Empty on every folder, and Save draft on the account, which needs a payload no menu has.
The schema has no way to declare an action without a menu item. Owner-only is a question the
platform's levels do not ask either — `admin` is still held by grants written before ADR 0116 — so the
rule lives where the credential is used, in the service.

## Consequences

- An `edit` grantee on a shared mailbox can file, junk and trash mail, and cannot remove any of it
  from the owner's server. The owner empties Trash.
- The mail plugin still draws Delete for good and Empty for a grantee; pressing either fails with the
  service's refusal. Hiding them needs the view to know whether the reader owns the account.
- `mirror.test.ts` holds both refusals, for Trash and for a server with no Trash, beside a grantee's
  move to Trash that still works.
