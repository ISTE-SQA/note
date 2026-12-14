# 0027 — A mail is a conversation from the first message, the conversation belongs to the account, and a folder lists each mail it holds

- **Status:** accepted
- **Date:** 2026-08-16
- **Revised:** 2026-09-23
- **Absorbs:** 0070, 0090, 0217
- **Related:** [0164](0164-drafts-and-deletion-reach-the-server.md), [0155](0155-a-folder-nobody-wants-is-hidden-not-deleted.md), [0025](0025-an-unsent-message-is-a-container.md), [0197](0197-a-reply-carries-the-thread-and-folds-it.md), [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)

## Context

Mail used to be mirrored one folder at a time, threaded within the folder, with a lone mail sitting in
its folder as itself until a reply promoted it into a `mail-thread`. Each part of that broke:

- **A conversation spans folders.** The mail you send is in `Sent` and the answer arrives in `INBOX`;
  threading per folder files the two halves of one exchange in two places.
- **Identity was retroactive.** The container that is "this conversation" did not exist until
  somebody replied, and promotion re-parented the mail. Every link, embed, search hit and chat message
  that pointed at the mail kept pointing at one message buried in a conversation it knew nothing about —
  file the mail you just sent, and watch the answer arrive somewhere else.
- **A folder's one row per conversation hid mail.** In a thread you started, everything you sent later
  was in `Sent` with no row of its own, and the one row showed the conversation's latest message — theirs.
- **The mirror never paged backwards**, and never re-read read state, so mail older than the first pass
  stayed upstream for ever and a mail read in Thunderbird stayed bold here.

The objection behind lone mails — a receipt is not a conversation, and a level holding one thing
forever is noise — is about **presentation**, and is answered in the views, not the model.

## Decision

### 1. A message is created inside a conversation, always

`mail-message` is `creatableIn: ["mail-thread"]` and `mail-folder` holds no loose messages, so the
registry enforces it: **a message's parent is its conversation, by construction**. `conversationFor`
reads `parentId` and **throws** rather than repairing. There is no promotion and no demotion:
discarding the only reply leaves a thread of one, which is what a mail is.

- **A conversation of one is drawn as a mail** — expanded, not collapsible — by `MailThread.vue`.
- **What you drag from a list is the conversation** (`row.reference`): a person filing a mail is filing
  the exchange, and a reference to it keeps working as the exchange grows. An embed shows the
  conversation.
- `threadKey` stays on the message as well as the thread: a reply's `References` header is built from
  it.

### 2. A conversation belongs to the account

The mirror builds one index of thread keys per **account**, so a message joins its conversation
wherever that already is. The thread is created in the folder where its first message landed — usually
`INBOX` for one somebody began with you, `Sent` for one you began. **Trash and Junk are the exception**
and keep conversations of their own ([0164](0164-drafts-and-deletion-reach-the-server.md)), or a deleted mail would be filed straight back.

`config.path` is recorded on every message, and flagging groups by it: a reply living in the `INBOX`
thread carries a `Sent` uid, and flagging that uid against `INBOX` would mark an unrelated mail read.

A mail filed in two folders upstream (Gmail's `All Mail`, a copy rule) is mirrored once.

### 3. A folder lists its mail, one row each

**Every mail gets a `link` in the folder it arrived in**, including when its conversation lives in that
folder. `link` is the platform's own second name for a container: a real row with its own place and
ACL, whose title, icon and content are the target's. So there is exactly one container per mail and as
many pointers to it as the server has copies.

- **The link points at the message, not the conversation.** A folder is a record of what the server put
  in it; a `Sent` whose rows were conversations shows what the _other_ person said.
- **A conversation carrying `config.filed = FILED_VERSION`** (`src/lib/thread.ts`) is not a row of its
  own; its links are. The mark is on the conversation rather than worked out by the list, because the
  platform pages the folder and a conversation and its links can be on different pages. The mirror
  writes it on every conversation it opens; `rehome` and `joinConversation` keep the links.
- The list draws a link as the mail it points at, with the conversation's message count and draft mark
  beside it. **Clicking opens the conversation at that mail**, and only the clicked row is marked as
  being read.
- **A conversation stores its own row data** in `config.summary` — latest sender, date, preview, count,
  unread, waiting drafts — written by the mirror as it stores each message, recomputed where `seen`
  changes, kept for drafts by the draft index. It is derived state: a conversation with none is counted
  by listing it, since writing it is the one step the mirror may fail without losing mail.
- A conversation holding only a draft has no mail to be listed by, and still draws as a row.

### 4. The account is a view, and the server names the folders

`mail-account` is not `structural`: opening it shows the rail of folders, the list and the mail being
read. The rail is ordered by what a folder is _for_ — `config.role`, from the server's `SPECIAL-USE`
flags — because `Sent`, `Sent Items` and `Gesendete Objekte` are the same folder and only the server
can say so. Which folders show is [0155](0155-a-folder-nobody-wants-is-hidden-not-deleted.md).

**Drafts has a folder, made of links.** One `mail-folder` with `config.role = "drafts"` — the server's
`\Drafts` mailbox when it declares one ([0164](0164-drafts-and-deletion-reach-the-server.md)), else one of ours with no `path` — holding a
link to every `mail-draft` in the account; a reply is still written inside the conversation it answers
([0025](0025-an-unsent-message-is-a-container.md)). It is kept by the platform's `container.changed` events, not by sweeping: drafts
change far more often than a mailbox is polled. Drafts written before the folder existed were covered
once by a backfill, recorded on the account as `draftsIndexed`.

**Sending files a copy**: the message is composed to MIME once, handed to SMTP and `APPEND`ed to
`\Sent` with `\Seen` ([0025](0025-an-unsent-message-is-a-container.md)).

The invitation calendar chosen when `calendarId` is empty is written back to the account, so it is
asked once rather than once per session; a reader who may not configure the account keeps the
session's answer.

### 5. The whole history is imported, paced, by default

**Poll and import are different things.** The poll is unchanged: a window of what is new, per folder,
per minute (`recent`, default 50). The import is a separate walk backwards:

- **One `SEARCH ALL`, then exact `UID FETCH` pages of 25 below the cursor**, paced two seconds apart by
  `BulkJobs` ([0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)) — about seven hundred mails a minute, slower than a person scrolling.
  `SEARCH ALL` answers with numbers, so even a huge mailbox is a few hundred kilobytes, asked once.
  Rejected: lowering `recent` (one number for every folder, a full fetch every poll) and `SEARCH
BEFORE <date>` per page (expensive, and dates are not a cursor).
- **The cursor is `oldestUid` on the folder, and it is the lowest uid _asked for_**, not the lowest
  that came back, or a page of deleted mail asks for the same window forever. The import resumes after a
  restart and stops at `historyComplete`.
- **`importHistory` is a per-account setting, on by default.** Off leaves the recent window, and
  upstream search ([0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)) reaches the rest. The account's actions are "Import the whole
  history" (🟡 `confirm`) and "Stop importing" (🔵, `view`).

### 6. Read state comes back, both ways

`syncFlags` reconciles `\Seen` in both directions every pass — a mail marked unread elsewhere is unread
here. With `CONDSTORE`, `changedSince` the folder's `flagModseq` returns only what moved; without it,
the newest 200 uids are asked about (`flagWindow`). The development GreenMail has no `CONDSTORE`, so the
fallback is the path tests exercise.

### 7. A pass that finds nothing costs nothing

- **The account index is built on demand, once per pass**, from `iterateByType("mail-message")` in
  pages of 500 filtered to the account — never by walking every thread. A folder with nothing new asks
  for nothing. A pass over a fully imported, quiet account lists **no containers** (asserted in
  `mirror.test.ts`).
- **The flag window is fingerprinted**: FNV-1a over `uid:seen` pairs into `flagDigest`. A matching hash
  means nothing moved, without looking at a container; a collision costs one missed pass.
- **A rebuilt mailbox** (`UIDVALIDITY` changed) drops `lastUid`, `oldestUid`, `historyComplete`,
  `gapsChecked`, `flagModseq` and `flagDigest`, in the one place that detects a rebuild.

### 8. A plugin may place a link in its own container

`AclService.typesNameEachOther` honours a `creatableIn: ["*"]` wildcard on the **child's** side only.
The parent must still name the child type outright (`mail-folder` names `link`), because that half
bounds a service's reach; a `contains: ["*"]` read as consent would hand a plugin's service edit on
every type in the product inside its own containers.

## Consequences

- One container per mail plus one conversation per mail, for ever, and one link per mail in the folder
  it arrived in. A folder costs what its mail count says, and the list pays a read per link row.
- A reference to a mail keeps working as the conversation grows; nothing moves under the reader, so
  `MailActions` does not navigate after starting a reply.
- A mailbox arrives in full over hours. The import is one more IMAP connection per account while it
  runs; a server that limits connections refuses the import's and the poll keeps working. A folder gone
  upstream fails its import every tick, logged, without stopping the others.
- A mail read in another client is read here within one poll (measured at 30 s on GreenMail).
- **Old shapes are not handled in the product.** The move to conversations-from-the-first-mail was a
  one-off script on the one instance; `mendFiled` in `mendAccount` (`mailFiledMended`, version 1,
  bounded at 200 writes a pass) links older conversations' mail once. Until a conversation is reached it
  draws as before, so nothing disappears.
- A draft save racing `mendFiled`'s write of the mark can lose the mark; the conversation then draws
  beside its links — a duplicate row, nothing lost. Left as a known edge.
- Two folders holding a thread with the same key (possible only from before) resolve to whichever the
  pass sees last, and the other becomes the source of links.

## History

- 2026-08-16 — Threading per account; folders hold links to mail filed elsewhere; sending `APPEND`s to
  `\Sent`; a drafts folder of links; the account is a view; the `link` wildcard on the child side (was
  ADR 0027).
- 2026-08-26 — Whole history imported by default, paced and resumable; `\Seen` synced both ways; lazy
  account index and fingerprinted flags (was ADR 0070).
- 2026-08-29 — A message is created inside a `mail-thread` from the first one; promotion, demotion and
  `collapseSingles` removed; `config.summary` on the thread; dragging files the conversation (was ADR
  0090).
- 2026-09-15 — The drafts folder is the server's `\Drafts` when it has one; Trash and Junk keep their
  own conversations (see [0164](0164-drafts-and-deletion-reach-the-server.md)).
- 2026-09-23 — Every mail gets a link row in the folder it arrived in, including its home folder;
  `config.filed` and `mendFiled` (was ADR 0217).
- 2026-12-14 — A read's local write takes the account lock (`mirror/reading.ts`): `STORE \Seen` first, outside it, then each mail re-read and only `seen` written, and the touched folders' `flagDigest` dropped so the next pass applies the server's answer. Every `seen` and `imagesLoaded` write re-reads the mail first. A flag pass that fetched before the `STORE` used to write `seen: false` back.
