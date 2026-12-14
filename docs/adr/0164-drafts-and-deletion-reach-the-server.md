# 0164 — Drafts and deletion reach the server, and only the account's owner deletes for good

- **Status:** accepted
- **Date:** 2026-09-15
- **Revised:** 2026-09-17
- **Absorbs:** 0196
- **Related:** [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0025](0025-an-unsent-message-is-a-container.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)

## Context

Two things were missing from mail, and both came up the day a real mailbox was imported.

**Drafts from other clients were not drafts.** Drafts saved in Outlook web are messages in the server's
`\Drafts` mailbox, and the mirror filed them as received mail nobody could edit or send. Beside it the
plugin kept a `Drafts` folder of its own for drafts written here, so the two sets never met.

**Nothing could be deleted.** The mirror only ever marked mail read upstream.

Once deletion existed, the security review of 2026-09-17 (M2) found who could do it: the actions are
undeclared RPCs, so the platform charges `edit` and the mail service runs them on the **owner's** IMAP
credential whoever asked. An `edit` grantee on a shared account — who may send as the owner
([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)) — could expunge Trash, past the server's trash and this platform's, where no restore
reaches.

## Decision

### 1. The server's drafts mailbox is the drafts folder, both ways

- **A message in `\Drafts` is mirrored as a `mail-draft`**: into the conversation it answers when that is
  mirrored, into the folder otherwise, with To, Cc, Subject, threading headers, body and attachments.
- **A draft is its `Message-ID`, not its uid.** IMAP cannot change a message, so every client saves by
  appending a new copy and removing the old one. The draft records `messageId` and `upstream: { path,
uid }`. A copy under an unknown uid is a newer save (updated here silently — mirrors are
  last-write-wins) or a new draft; a draft whose uid and `Message-ID` have both left the mailbox was sent
  or discarded elsewhere and is removed here. A pass reads at most 500 drafts, and past that takes
  nothing to be gone.
- **The composer saves to the server** three seconds after typing stops, and on close: `saveDraft`
  composes the draft as a sent mail would be composed, `APPEND`s it `\Draft \Seen`, and removes older
  copies with the same `Message-ID`. The uid is recorded under the account's lock, so a pass never reads
  this side's own save back as somebody else's. Sending or discarding a draft here removes it upstream,
  through the deletion event.
- **Nothing is saved for an account whose server has no drafts mailbox**: creating one on somebody's
  server is not a side effect of typing. A drafts folder of ours is folded into the server's once the
  server's is known (`DraftIndex.ensureFolder`).

### 2. Delete, Junk, Not junk and Empty are server operations

- **Delete** moves to `\Trash`, and deletes for good when the mail is already there or the server has
  no Trash. **Junk** moves to `\Junk`; **Not junk** moves out of Junk to the Inbox. **Empty** deletes
  everything in Trash or Junk. Folders are found by `SPECIAL-USE`, with imapflow's inference from
  localised names where a server has none — no configuration.
- **The server first; only what it took is removed here.** A mail gone from this list and still in the
  Inbox on the phone is the one state nothing would correct.
- **Trash and Junk keep conversations of their own** (`isolatedRoles`). A conversation is account-wide
  ([0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)), so a mail deleted from one would otherwise be filed straight back into it from
  Trash on the next pass.
- Delete and Junk / Not junk sit beside Reply on every mail; Empty in the header of Trash and Junk.

### 3. Deleting for good is the account owner's

**The mail service compares the user the platform names in the RPC envelope with the account
container's `ownerId`, read from the platform, and refuses both expunging branches to anybody else**
(`isOwner` in `service/mirror.ts`):

- `trash` refuses the **whole call, before anything moves**, when any mail in it would be deleted rather
  than moved (already in Trash, or no Trash). A grantee's Delete from the Inbox is still a move to Trash.
- `emptyFolder` refuses anybody but the owner.
- **A call that names no user is not the owner's.**
- Junk, Not junk and `saveDraft` stay at `edit`: each moves or replaces mail and destroys none.
  `saveDraft` checks the draft is inside the account the platform authorised, or a crafted call could
  save somebody else's draft through it.

Every move and every Empty is logged with the acting user beside the account, because the upstream
server's own log only ever names the owner.

### 4. None of these is declared, and none is the assistant's

`saveDraft`, `trash`, `junk`, `notJunk` and `emptyFolder` are RPC actions with **no manifest entry**,
listed as pushes in `packages/server/test/manifests.test.ts`, so the assistant cannot reach them. A draft
the assistant writes reaches the server only when a person edits it in the composer.

They stay undeclared on purpose. Declaring them would say `edit` out loud and change no answer —
undeclared already costs `edit` — and a declared action is drawn in the context menu
([0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)): Empty on every folder, Save draft on the account. Owner-only is not a question the
platform's levels ask (`admin` is still held by grants written before [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)), so the rule lives
where the credential is used, in the service.

### Removal acts only on the server's own drafts

A draft is removed, and older copies replaced on save, only in the server's own `\Drafts` mailbox from its
listing — never a mailbox a draft's `config` names — and only exact `Message-ID` matches carrying `\Draft`;
a non-draft match refuses the whole removal. A drafts folder whose `path` disagrees with the server saves
nothing. `upstream: { path, uid }` is this side's note for the mirror, never an address to act on. The
courier's "sent" mark carries its own seal, and an unsealed one is ignored (security review 2026-12-14, M4). Actions
resolve their account by walking up to the `mail-account`, never by taking the parent (M5). IMAP refuses to
log in where `STARTTLS` is not offered, unless `MAIL_TLS_INSECURE` is set (L22).

Discarding a draft is still `edit`'s, and it is a delete upstream; the deletion event names no actor, so it
is logged without one. A grantee can therefore remove the owner's **drafts** from the server — nothing else.

## Consequences

- An Outlook draft opens here as a draft and can be finished and sent; a draft started here is in
  Outlook's Drafts within seconds.
- Embeds in a saved draft are not converted (that happens at send, [0025](0025-an-unsent-message-is-a-container.md)), so another client
  sees the text without them; attachments of a draft written here are not uploaded with the saved copy.
- A draft edited in both places between two passes keeps whichever save the server holds last, and a
  composer open while a newer save arrives has its body replaced under it by the platform's splice.
- Only the composer triggers a save. A draft changed by the assistant or `edit_container` stays local
  until a person types in it.
- There is no conversation-level Delete in the list; it is per mail, beside Reply.
- An `edit` grantee can file, junk and trash mail and cannot remove any of it from the owner's server.
  The plugin still draws Delete for good and Empty for a grantee; pressing either fails with the
  service's refusal — hiding them needs the view to know whether the reader owns the account.
- `mirror.test.ts` holds both refusals, for Trash and for a server with no Trash, beside a grantee's
  move to Trash that still works.

## History

- 2026-09-15 — The server's `\Drafts` is the drafts folder both ways; Delete, Junk, Not junk and Empty
  are server operations; Trash and Junk keep their own conversations (was ADR 0164).
- 2026-09-17 — Expunge and Empty restricted to the account's owner, after security review M2 (was ADR
  0196).
- 2026-12-15 — Draft removal only in the server's `\Drafts`, exact `\Draft` matches; sealed sent mark; account by ancestor; IMAP requires STARTTLS (security review 2026-12-14).
