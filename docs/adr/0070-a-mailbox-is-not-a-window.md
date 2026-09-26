# ADR 0070 — A mailbox is not a window

- **Status:** superseded by [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md) — a bulk fetch is
  paced, resumable and asked for; this makes one of them the default for mail, and says why
- **Follows:** [ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) — upstream search was
  the answer to "my mail from March is not here". It is still the answer for an account that turns
  this off

## Context

Three things were owed on mail, and they turn out to be one thing.

**The mirror never paged backwards.** `fetchRecent` takes a window at the end of a mailbox and then
follows `lastUid` forwards. Mail older than an account's first pass stayed on the IMAP server for
ever. Upstream search (ADR 0062) softened it — you could find such a mail and mirror the one you
clicked — but a folder still had a floor, and everything the platform is _for_ stops at that floor:
the index, the agent, an embed, a link from a document to the mail it is about.

**Read state was inbound-blind.** `seen` was written once, when a mail arrived, and `markSeen` pushed
our side up. Nothing ever asked the server the question again, because the pass never revisits what
is below the high-water mark. A mail read in Thunderbird stayed bold here for ever.

The user's answer to both was short: _"for mail the whole history should be imported, with respecting
rate limits of course"_, and on read state, _"does the protocol have a mark read? but honestly I do
not really care, as this will be the only mail program I really use"_.

**It does.** `\Seen` is one of IMAP's base flags, `STORE` sets it and `FETCH … (FLAGS)` reads it, and
RFC 7162's `CONDSTORE` extension exists precisely so that a client can ask "what has changed since
`<modseq>`" instead of asking about every message. That is worth building even for a single-client
user: this instance is not the only reader of that mailbox — a phone is, and so is whatever the
university's webmail is — and the cost is one request per folder per pass.

### Why the two are one problem

Importing a hundred thousand mails makes every per-pass cost in this plugin matter. Two were already
there and neither had ever been under load:

- The **account index** — every folder's children, listed to find which conversation a new mail
  belongs to — was built at the top of _every_ pass. With the history imported that is tens of
  thousands of containers listed every minute to discover that nothing arrived.
- Reconciling flags needs the container behind a uid, which is the same walk again.

So the import cannot ship without making the pass cheap, and the flag pass cannot ship without the
same fix. One ADR.

## Options

### Where the history comes from

**Lower `recent` until it covers everything.** Rejected outright: it is one number for every folder,
it makes each poll fetch the entire mailbox, and there is nothing paced about it. It is exactly the
"bulk load melts somebody else's server" line in the risk register.

**Page backwards with `SEARCH BEFORE <date>` per page.** Rejected. It asks an expensive question a
thousand times, and dates are not a cursor — mail arrives out of order and `BEFORE` is a day's
resolution.

**One `SEARCH ALL`, then walk the uids from the end.** Chosen. `SEARCH ALL` answers with the mailbox's
uids — _numbers_, so even a mailbox nobody could read in a lifetime is a few hundred kilobytes — asked
**once** at the start of the import. Every page after that is an exact `UID FETCH` of the twenty-five
below the cursor. Pages are exact, deleted mail cannot stall the walk, and the cursor is
`oldestUid` on the folder container, so an import survives a restart and resumes rather than starting
over.

The cursor is **the lowest uid asked for**, not the lowest one that came back. A page whose mail has
all been deleted yields nothing, and a cursor taken from what arrived would ask for the same empty
window until somebody noticed the traffic — the stall the chat mirror hit from the other direction.

### Whether it is on by default

`Note.md` §7.6 and §7.7 both say a mirror never bulk-loads, and this ADR does not repeal that. The
distinction it draws is between the **poll** and the **import**:

- the poll is unchanged — a window of what is new, per folder, per minute;
- the import is a separate, paced, resumable, stoppable walk that runs in the background: twenty-five
  mails every two seconds, about seven hundred a minute, which is slower than a person scrolling.

That is a mailbox arriving over hours rather than a burst any server would be right to throttle, and
it is why "import everything" can be the **default** rather than a menu item nobody finds.
`importHistory` is a per-account setting, on unless somebody turns it off, and an account with it off
behaves exactly as mail behaved before this ADR. The menu item exists too, for an account that turned
it off and changed its mind — and `stopImport`, because a job started by a setting still has to be
stoppable by a person.

### How read state comes back

**Re-read the window on every pass and compare bodies.** No: that is a body fetch per mail per minute.

**`FETCH (FLAGS)`, and let the server decide what it costs.** Chosen, in two shapes:

- With `CONDSTORE`, `changedSince` the modseq stored on the folder answers with only what has moved —
  an empty response on a quiet mailbox, whatever its size, and no container listed at all.
- Without it, the newest 200 uids are asked about directly. That is the bound: an imported history of
  forty thousand mails is not re-checked every minute, and mail old enough to be outside the window
  has settled. The development GreenMail is one of these, so the fallback is the path the tests and
  the dev stack actually exercise.

**Both directions.** A mail marked _unread_ again elsewhere is unread here. That is the half a "mark
it read here too" implementation quietly leaves out.

### Making the pass cheap enough for either

Two changes, and they are what the rest of this rests on:

1. **The account index is built on demand, once per pass.** A folder with nothing new asks for
   nothing. A pass over a fully imported account that finds no new mail and no changed flag now lists
   **no containers at all** — asserted in `mirror.test.ts`.
2. **The flag window is fingerprinted.** A server without `CONDSTORE` answers with the same 200 flags
   every pass, and comparing them against the containers would mean listing the containers — the cost
   just removed. So the answer is hashed (FNV-1a over `uid:seen` pairs) into `flagDigest` on the
   folder, and a pass whose hash matches the stored one knows nothing has moved without looking at a
   single container. A collision costs one missed pass, not a wrong flag.

## Decision

1. `MailProvider` gains `listUids`, `fetchUids` and `fetchFlags`; `imap.ts` implements them with
   `SEARCH ALL`, `UID FETCH` and `FETCH (FLAGS)` + `changedSince`.
2. `MailMirror.importHistory(accountId, job)` walks every folder of an account backwards, paced by
   `BulkJobs`, resuming from `oldestUid` and stopping at `historyComplete`.
3. `MailMirror.syncFlags` reconciles `\Seen` in both directions on every pass.
4. The account index is lazy; the flag window is fingerprinted.
5. A rebuilt mailbox (`UIDVALIDITY` changed) drops `oldestUid`, `historyComplete` and `flagModseq`
   along with the high-water mark, in the one place that detects a rebuild.
6. `importHistory` is a per-account setting, defaulting to on, with `importHistory` and `stopImport`
   actions on the account (🟡 `confirm` and 🔵 `write`).

**And the calendar an invitation is filed in is remembered.** It was already a setting on the account
(`calendarId`, a container picker); what was still a module variable was the _answer to the question_
when the setting was empty. It is now written back to the account, so the question is asked once
rather than once per browser session. A reader who may not configure the account keeps the session's
answer, which is what that variable was always for.

## Consequences

- A mailbox arrives in full, over hours, with a floor of nothing. Proven against the dev GreenMail on
  2026-08-26: the cursor rewound to uid 5, the next tick walked back to uid 1 and reported
  `imported Alice (GreenMail): 4 mails`, and the tick after that cost no upstream request at all.
- A mail read in another client is unread here within one poll — measured at 30 s end to end, against
  GreenMail, which has no `CONDSTORE` and therefore takes the slower of the two paths.
- A pass over a quiet account is cheaper than it was before any of this: one `LIST`, one `FETCH` per
  folder for what is new, one `FETCH (FLAGS)` per folder, and no container listing.
- The import is one more connection per account while it runs, beside the poll's. IMAP servers expect
  several from one client; a server that limits them will refuse the import's and the poll keeps
  working.
- A folder whose mailbox has gone upstream (`Sent` on a rebuilt test server) fails its import every
  tick and is logged. It does not stop the other folders, and the line is only written when something
  was actually imported or stopped.
- **An account can still say no.** `importHistory: false` restores the previous behaviour exactly, and
  upstream search (ADR 0062) is still what reaches what is not here.
