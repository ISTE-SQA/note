# 0217 — A folder lists its mail, one row each

- **Status:** superseded by [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-23
- **Amends:** [0027](0027-a-conversation-belongs-to-the-account.md) (a folder links to the mail filed
  elsewhere), [0090](0090-a-mail-is-a-conversation-from-the-first-one.md) (the conversation's row)

## Context

`Sent` was reported broken: a thread you had written in showed the other person's newest message, and
the second and third things you sent in it were not there at all — "only the first sent message in a
thread is shown".

Both came from one rule. A conversation lives in the folder its first mail landed in, and ADR 0027
gave a folder a link only for mail whose conversation lived **somewhere else**. The conversation's own
row stood for every mail of it that arrived in its home folder. So in a thread you started, everything
you sent afterwards was filed in `Sent` with no row of its own, and the one row there was the
conversation's summary — which is its latest message, and in an exchange that is usually theirs. The
same thing happened the other way round in the inbox of a thread somebody else started.

## Decision

**A folder's rows are its mail, one each.** Every mail gets a link in the folder it arrived in,
including when its conversation lives in that folder. A conversation that carries
`config.filed = FILED_VERSION` (`src/lib/thread.ts`) is not a row of its own: its links are. The mirror
writes the mark on every conversation it opens.

The list draws a link as the mail it points at — its sender, recipients, preview, date and read state —
with the conversation's message count and draft mark beside it. Clicking one opens the conversation
**at that mail** (`queueMessage` / `showInThread`), and only the clicked row is marked as being read,
because several rows can now open the same conversation.

The mark is on the conversation, not something the list works out, because the folder is paged by the
platform: a conversation and the links into it can be on different pages, so no page can tell on its
own that a conversation is covered.

**Mail mirrored before this** is mended by `mendFiled`, the fourth repair in `mendAccount`
(`mailFiledMended`, version 1): each unmarked conversation is listed once, its mail that has no row in
its own folder is linked, and the conversation is marked. It is bounded at the repairs' shared 200
writes a pass and runs after the date repairs. Until a conversation is reached it draws exactly as it
did before, so nothing disappears while the repair is under way.

`rehome` no longer deletes the home folder's links to a marked conversation's mail, and
`joinConversation` links every moved mail that has no row yet, dated by the mail.

## Consequences

- One more link per mail in its home folder, which is one more row per mail in a folder listing. The
  list already paid a read per link row, so a folder now costs what its mail count says rather than its
  conversation count. That is the point, not a side effect.
- A conversation holding nothing but a draft has no mail to be listed by, and still draws as a row.
- A draft save that races the repair's write of the mark can lose the mark. The conversation then draws
  beside its links until something re-marks it. It shows a duplicate row and loses nothing, so it is
  left as a known edge rather than guarded.
