# 0090 — A mail is a conversation from the first one

- **Status:** superseded by [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29

## Context

ADR 0023 built a thread only when a conversation existed to hold. A mail nobody had answered sat in
its folder as itself; the reply that arrived promoted it — `MailMirror.promote` made a `mail-thread`,
moved the message inside, and from then on the shape was the one it always was. The argument was
about the tree: every message used to get a container wrapped around it the moment it arrived, which
put a level in the tree that contained exactly one thing, for ever, for the overwhelming majority of
mail. A receipt is not a conversation. ADR 0027 kept the rule and moved the conversation up a level,
so that a thread belongs to the account rather than to a folder.

The argument is a good one and it is about **presentation**. It was answered in the **model**, and
that is the mistake.

**Identity became retroactive.** The container that is "this conversation" does not exist until
somebody replies. So everything that pointed at the mail before that moment — a link in a project
folder, an embed in somebody's notes, a search hit, a chat message — keeps pointing at one message
that is now buried inside a conversation it has no idea exists. The reply that arrives tomorrow is
not visible from any of them, and nothing anywhere reports that the thing you filed has stopped being
the whole of what you filed. This is the case that found it: file the mail you have just sent
somewhere you will look for it, and watch the answer to it arrive somewhere else.

**Promotion also moves the mail.** `promote` re-parents the message it wraps. Anything that had
resolved its place — its ancestry, the folder listing it appears in, the ACL it inherits — resolved
something that is no longer true, and the only reason nothing breaks outright is that the platform
keys everything by id.

The two repairs that suggest themselves are both worse. Rewriting existing links on promotion changes
what somebody pointed at, and there is no way to tell a reference that meant "this conversation" from
one that meant "this message". A reference that follows a mail up into its conversation is a
mail-only mode the shell would have to understand, and it is a special case that exists solely
because the model refuses to say what the conversation is.

## Decision

**A message is created inside a `mail-thread`, always, from the first one.** A conversation is not
something that happens to a mail; it is the mail, and the second message is the ordinary case of a
thing that already had a name. `mail-message` becomes `creatableIn: ["mail-thread"]` and
`mail-folder` stops holding messages, so the invariant is enforced by the registry rather than
assumed by five readers.

What follows is deletions, which is the tell. `MailMirror.promote` and its client twin in `draft.ts`
go. So do the `singles` half of the account index, the three-way branch in `storeMessage`, and
`demote` — the rule from ADR 0025 that discarding the reply which _made_ a conversation un-made it
again. There is no conversation to un-make: throwing away a draft now leaves a thread of one message,
which is what a mail is.

**A message's parent is its conversation, by construction.** That is what pays for the change at the
call sites. The folder list resolved the conversation behind a link row with a request on every
click; it is now `parentId`, known from the listing the row was drawn from. And the same fact is what
makes the reference right:

**What you drag is the conversation.** A row picked out of a folder and dropped in a project folder
produces a link to the thread, not to the message — which is what somebody filing a mail is asking
for, and which is exactly what ADR 0027's `Sent` link deliberately is not. Those two are not in
conflict: the mirror's link is a record of what the server put in a mailbox, and a folder whose rows
were conversations would show you the last thing the _other_ person said under the heading `Sent`. A
reference a **person** makes is about the exchange. What you drag is now what you would open by
clicking, which is the rule that was already true of every other row in the product.

### The presentation cost is paid in the views

ADR 0023's objection stands and is answered where it belongs.

**A conversation of one is drawn as a mail.** `MailThread.vue` documented the assumption that there
is more than one thing in it; with one message it draws that message expanded and not collapsible,
which is what `MailMessage.vue` draws. One mail and a conversation are the same thing on screen,
differing only in how many of them there are — which was already this plugin's line, and is now true
of the model as well.

**A folder still lists in one request.** A thread's row was summarised by listing its messages, which
was affordable while most rows were lone mails costing nothing, and is one listing per mail once
every mail is a thread. So the row a conversation draws is stored on the conversation:
`config.summary` holds the sender, date and preview of its most recent message, how many there are,
whether any is unread, and how many unsent replies are waiting. It is written by the mirror as it
stores each message — no listing, the message is in hand — recomputed by the two places that change
`seen`, and kept for drafts by the index that already follows them. A conversation with no summary is
counted by listing it, which is the fallback for the one write the mirror may fail without losing the
mail — see below.

**The account index stops walking every thread.** It used to list the children of every conversation
in the account to answer one question — which container mirrors uid _n_ of mailbox _p_, for the flag
pass. That was already tens of thousands of listings on an imported mailbox, and one per mail after
this. It is now built from `containers/by-type`, in pages of five hundred, and **only when something
asks**: a pass that finds new mail needs the conversations and their links, which is one listing per
folder, and never touches the messages at all.

### There is no migration in the product

ADR 0023 shipped `collapseSingles`, a repair that walked every folder to unwrap the threads of one the
_previous_ shape had left behind, and then carried a flag on each folder for the rest of its life to
keep from doing it again. The reverse of it was written and then taken back out: this is a pre-release
product with one instance, and the mailbox on it was brought to the new shape by a **script that ran
once and was deleted** — loose mail into conversations keyed by its `threadKey`, a summary counted
onto every thread, the conversation stamped onto every link.

What that buys is that no reader has to hold two shapes in mind. `mail-message` is
`creatableIn: ["mail-thread"]` and the registry enforces it, so "a message's parent is its
conversation" is a fact rather than something that is usually true: `conversationFor` reads `parentId`
and **throws** rather than repairing, the folder list has no branch for a mail sitting loose in one,
and `MailActions` no longer navigates after starting a reply, because nothing moves under the reader.

The one fallback left is not about old data. A folder counts a conversation whose summary is missing,
because writing that summary is the one step the mirror may fail without losing the mail — and a row
drawn blank would hide a message that is really there.

## Consequences

- One extra container per mail, for ever. On a mailbox imported in full (ADR 0070) that is a row per
  mail, and it is the price of the conversation having a name before it is a conversation.
- A reference to a mail keeps working as the exchange grows — which is the whole point — and an
  embed of one in a document now shows the conversation rather than the message it started with.
- `threadKey` stays on the message as well as on the thread, redundantly: it is what a reply's
  `References` header is built from, and how the folder list matches a container that has gone against
  the rows it still has.
- An instance mirrored under ADR 0023 and **not** run through that script would draw blank rows and
  file a second conversation for every reply. There is one instance, and it was.
- A folder's listing costs one request again, and a _conversation's_ row now costs nothing where it
  cost a listing before this. The summary is derived state and says so: a reader that finds none
  falls back to counting.
- The flag pass reads the message index in pages of the whole instance's messages rather than by
  walking the account's threads. It is filtered to the threads of the account being read, so two
  accounts with an `INBOX` each cannot collide on `INBOX:1`.
- `link` rows in `Sent` and in `Drafts` still point at the **message** and the **draft**. Nothing
  about ADR 0027 changes except that the conversation behind one is now free to resolve.
