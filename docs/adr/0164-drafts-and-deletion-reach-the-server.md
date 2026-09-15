# 0164 — Drafts and deletion reach the server

- **Status:** accepted
- **Date:** 2026-09-15
- **Amends:** [0027](0027-a-conversation-belongs-to-the-account.md) (a conversation is account-wide,
  except in Trash and Junk; the drafts folder is the server's own when it has one),
  [0090](0090-a-mail-is-a-conversation-from-the-first-one.md) (a draft from the server joins its
  conversation), [0035](0035-what-the-agent-may-do.md) (five more pushes, all out of the assistant's reach)

## Context

Two things were missing from mail, and both came up the day a real mailbox was imported.

**Drafts from other clients were not drafts.** Drafts saved in Outlook web are messages in the server's
`\Drafts` mailbox, and the mirror filed them like any mail: a conversation and a `mail-message` nobody
could edit or send. Beside that folder the plugin kept a `Drafts` folder of its own (ADR 0027) for
drafts written here, and an account read before the server's folder had a role recorded kept using
ours, so the two sets never met — Outlook could not see what was written here, and this side showed
Outlook's drafts as received mail.

**Nothing could be deleted.** The mirror only ever marks mail read upstream. There was no Delete, no
Junk or Not junk, no Empty Trash, and the mirror never removed a mail at all.

## Decision

**The server's drafts mailbox is the drafts folder, kept in both directions.**

- A message in the `\Drafts` mailbox is mirrored as a `mail-draft`: into the conversation it answers
  when that is mirrored, into the folder otherwise, with To, Cc, Subject, threading headers, body and
  attachments. Drafts mirrored as mail by earlier versions are removed once and come back as drafts.
- **A draft is its `Message-ID`, not its uid.** IMAP cannot change a message, so every client saves a
  draft by appending a new copy and removing the old one. The draft records `messageId` and
  `upstream: { path, uid }`. A copy under an unknown uid is a newer save (updated here, silently: mirrors
  are last-write-wins) or a new draft; a draft whose uid and `Message-ID` have both left the mailbox was
  sent or discarded elsewhere and is removed here.
- **The composer saves to the server** three seconds after typing stops, and on close: `saveDraft`
  composes the draft as a sent mail would be composed, appends it `\Draft \Seen`, and removes older
  copies with the same `Message-ID`. The uid is recorded under the account's lock, so a pass never
  reads this side's own save back as somebody else's. Sending or discarding a draft here removes it
  from the mailbox, through the deletion event.
- Nothing is saved for an account whose server has no drafts mailbox: creating one on somebody's
  server is not a side effect of typing. A drafts folder of ours is folded into the server's once the
  server's is known.

**Delete, Junk, Not junk and Empty are server operations.**

- Delete moves to the `\Trash` mailbox, and deletes for good when the mail is already there or the
  server has no Trash. Junk moves to `\Junk`; Not junk moves out of Junk to the Inbox. Empty deletes
  everything in Trash or Junk. Folders are found by the server's `SPECIAL-USE` flags, with imapflow's
  inference from localised names where a server has none — no configuration.
- **The server first; only what it took is removed here.** A mail gone from this list and still in the
  Inbox on the phone is the one state nothing would correct.
- **Trash and Junk keep conversations of their own.** A conversation is account-wide (ADR 0027), and a
  mail deleted from one would otherwise be filed straight back into it from Trash on the next pass.
- Buttons: Delete and Junk / Not junk beside Reply on every mail; Empty in the header of Trash and Junk.

**None of these is reachable by the assistant.** `saveDraft`, `trash`, `junk`, `notJunk` and
`emptyFolder` are RPC actions with no manifest entry, listed in `manifests.test.ts` as pushes. A draft
the assistant writes reaches the server only when a person edits it in the composer.

## Consequences

- An Outlook draft opens here as a draft and can be finished and sent; a draft started here is in
  Outlook's Drafts within seconds.
- Embeds in a draft saved to the server are not converted (ADR 0162 runs at send): another client sees
  the text without them. Attachments of a draft written here are not uploaded with the saved copy.
- A draft edited in both places between two passes keeps whichever save the server holds last, and a
  composer open while a newer save arrives has its body replaced under it by the platform's splice.
- Only the composer triggers a save. A draft changed by the assistant or by `edit_container` stays
  local until a person types in it.
- There is still no conversation-level Delete in the list; it is per mail, beside Reply.
