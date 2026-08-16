# 0027 — A conversation belongs to the account, and a folder can point at it

- **Status:** accepted
- **Date:** 2026-08-16

## Context

Mail was mirrored one folder at a time. Each folder was read on its own, and the conversations in it
were built from what that folder already held: a mail nobody had answered sat in the folder as itself,
and the reply that arrived promoted it into a `mail-thread` beside it (ADR 0023, `mirror.ts`). Within a
folder that is exactly right.

It does not survive contact with **sending**, and sending was where three separate things were broken
at once.

- **Nothing was ever put in `Sent`.** The composer handed the message to SMTP and deleted the draft,
  with a comment saying the copy "comes back through the mirror as a message in the Sent folder". It
  does not. SMTP delivers to the far end and tells this end nothing; IMAP has no outbox, and the copy
  in `Sent` is put there by the client that sent it, with `APPEND`. So every mail sent from this
  product left no record anywhere — not here, not on the phone in your pocket.
- **A conversation cannot span two folders.** Even with the copy filed, the mail you send is in `Sent`
  and the answer to it arrives in `INBOX`. A mirror that threads within a folder files the two halves
  of one exchange in two places and calls neither of them the conversation: your replies are missing
  from the thread you are reading, and the mails in `Sent` are a list of orphans.
- **An unsent mail could not be found.** A draft lives inside the conversation it answers (ADR 0025),
  which is right — it is what the draft is about, and where it is written. It also meant the only way
  to find one was to remember which conversation you had left it in. There was no drafts anything, and
  no way to write to somebody you were not already talking to: every draft in the product was started
  by pressing Reply on an existing message.

The obvious repair for the second point — file the sent mail in `Sent` _and_ copy it into the thread —
is two containers for one mail that drift apart, and doubles every question about which is the real
one. The other obvious repair — one global "Conversations" place, with folders reduced to labels —
throws away the thing this product is for, which is that mail has a place in the tree.

## Decision

**A conversation belongs to the account.** The mirror builds one index of thread keys per account pass
rather than one per folder, so a message joins its conversation wherever that conversation already is.
The thread is created in the folder where the _first_ message of it landed, which is where the
conversation started: usually `INBOX` for one somebody began with you, `Sent` for one you began.

**A folder holds a link to what is filed elsewhere.** `link` is the platform's own second name for a
container (§2.3) — a real row with a place among its siblings and an ACL of its own, whose title, icon
and content are the target's, and which the shell already opens, reveals and drags as the thing it
points at. So `Sent` lists the replies you sent, each one a pointer into the conversation it belongs
to; nothing is copied, and there is exactly one container per mail.

The link points at the **message**, not at the conversation holding it. A folder is a record of what
the server put in it, and a `Sent` folder whose rows were conversations would show you the last thing
the _other_ person said. Opening one still lands in the conversation — the list walks up one level on
the click — so the context is a click away rather than a row away.

**Sending files a copy.** The message is composed to MIME once and used twice: handed to SMTP, and
`APPEND`ed to the account's `\Sent` folder with `\Seen`. One composition, so the record is the mail
that was sent rather than something resembling it. A server that refuses the append is reported and
not raised: the mail has gone, and telling somebody it has not is how it gets sent twice.

**Drafts get a folder of their own, made of links.** One `mail-folder` per account with
`config.role = "drafts"` — the server's `\Drafts` folder when it declares one — holding a link to
every `mail-draft` in the account. Nothing moves: the reply is still written inside the conversation it
answers. New mail written from the account view is created there directly and needs no link.

The folder is kept by the platform's `container.changed` events, which the service already subscribes
to, and not by sweeping: drafts are made and destroyed by people far more often than a mailbox is
polled, and walking every conversation once a minute to find the two that hold one is the bulk-loading
pattern the risk register is about. What events cannot cover — drafts written before the folder existed
— is covered once by a backfill, recorded on the account.

**The account is a view.** `mail-account` stops being `structural`: opening it gives the rail of
folders, the message list and the mail being read, three columns that each decide for themselves
whether there is room. The rail is ordered by what a folder is _for_ rather than by what it is called,
which is the other thing `config.role` buys — `Sent`, `Sent Items` and `Gesendete Objekte` are the
same folder and only the server can say so, through `SPECIAL-USE`.

### A platform change came with it

`AclService.typesNameEachOther` — the rule that decides how far a plugin service may reach past its own
types — refused a wildcard on either side. A `link` declares `creatableIn: ["*"]`, so the mail service
could not put one inside its own folder. The wildcard is now honoured on the **child's** side only: the
parent must still name the child type outright, because that half is what bounds the reach, and a
`contains: ["*"]` read as consent would hand any plugin's service edit on every type in the product
inside its own containers. A child saying "wherever I am accepted" is a claim about nothing until a
parent accepts it.

## Consequences

- One container per mail, in one place, with as many pointers to it as the server has copies. Search
  hits, embeds and links keep pointing at the same row when a conversation forms around it.
- A mail filed in two folders upstream (Gmail's `All Mail`, a copy rule) is now mirrored once and
  linked from the second folder, rather than stored twice.
- `config.path` is recorded on every message, and `read` groups by it before flagging `\Seen`. It has
  to: a reply that lives in the `INBOX` thread carries a `Sent` uid, and flagging that uid against
  `INBOX` would mark an unrelated mail as read. Messages mirrored before this fall back to their
  folder's path, which is what they were doing anyway.
- The mirror does one listing per folder per pass to build the index, which is what each folder used to
  do for itself. Cross-folder threading is not free — it is the same cost, spent once.
- Two folders that both hold a thread with the same key (possible only from before this) resolve to
  whichever the pass sees last, and the other becomes the source of links. The tree converges rather
  than duplicating.
- A link row costs one read to draw. That is why `Sent` links to messages and not to threads, and why
  the conversation is resolved on the click instead of on the listing.
