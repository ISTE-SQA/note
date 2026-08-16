# 0029 — Contacts are a question every plugin answers, and an invitation is delivered by the channel

- **Status:** accepted
- **Date:** 2026-08-16

## Context

An appointment nobody else knows about is a note to yourself. The calendar has had events since
milestone 4 and no way to ask anybody to one — and the two systems in this product that _do_ know
people, mail and RocketChat, had no way to be asked.

Two things had to be decided, and they are separable.

**Where do people come from?** The obvious answer is a contacts table in the platform: one `person`
type, everything else writes into it. It is wrong here for the reason most platform-owned data is
wrong here — it would need a merge policy (is `anna@example.org` the same human as `@anna`?), an
ownership story (who may edit the copy the mirror wrote?), and a migration every time a plugin learns
something new about somebody. And it would be _stale by construction_: the truth about who Anna is
lives on the chat server and in the mailbox, both of which are already mirrored.

**Who sends the invitation?** The calendar knows what an appointment is. It does not know SMTP, and
teaching it would put a second mail client in this repository — one that would also need an account,
credentials, a `Sent` folder and a threading story, all of which the mail plugin already has and none
of which the calendar should learn. The same argument applies twice over to RocketChat's REST API.

There is a third constraint that decides more than it looks like it should: **the agent must never
send** (§8, D14). Every capability a plugin publishes is a door, and the door to the capability
registry is one the agent is explicitly slated to walk through (`agent/tools.ts` says so). A "send an
invitation" capability with nothing marking it would become an agent tool the day that bridge is
built, silently.

## Decision

**Contacts are a capability, answered by everybody.** `contacts.search` is provided by any plugin
that knows people — the chat plugin from its mirrored `rocketchat-user` containers, mail from the
`From`, `To` and `Cc` of everything mirrored under an account — and the platform asks _all_ of them.
That is what `CapabilityRegistry.all(name)` is for, and it is the first capability with more than one
provider: `get` keeps meaning "the one plugin that does this" for `calendar.readInvitation` and its
kind. The caller merges by channel and address; the platform never claims two providers mean the same
human, because it cannot know.

**A provider only offers channels it can deliver.** The chat plugin knows everybody's mail address
and must not return it: the caller sends through whoever offered the contact, so an address offered by
something that cannot post it is an invitation that fails at the last step.

**An invitee is a channel and an address**, stored on the event's `config` like every other field of
an appointment (ADR 0021) — not a reference to a person container. A contact picked out of chat, one
found in a mailbox, and one typed into the box are then the same kind of row, which is what makes
"invite somebody this product has never met" the ordinary case rather than a missing feature. What is
deliberately absent is `PARTSTAT`: nobody here reads replies yet, and a field that always says "no
answer" is worse than no field.

**Delivery is `contacts.sendInvitation`, answered by the plugin that owns the channel.** The calendar
writes the invitation twice — as iCalendar `METHOD:REQUEST` (RFC 5545/5546) and as words — and hands
both to the channel. Mail sends iMIP (RFC 6047), so Outlook, Thunderbird, Gmail and Apple Mail all
draw it as an invitation with buttons rather than a file called `event.ics`. Chat posts the words,
because a chat client has nowhere to put an iCalendar. Which plugin took a given row is remembered on
it, so a row added by hand learns its provider the first time it is delivered, and a second mail
account installed later does not silently take over.

**The event says how, before it says whether.** Every row carries its channel and the button counts
what is about to leave: "Send 3 invitations — 1 mail, 2 messages". A person is entitled to know what
their click is going to do to somebody else's inbox.

**Sending capabilities are marked `humanOnly`** in the manifest. Today the flag is documentation with
one enforcement — the agent's tool set is fixed and does not include the registry — and the moment
the two are wired, the bridge filters on it. It is on the declaration rather than in the agent
because only the plugin knows that its own capability puts a message on somebody else's server.

## Consequences

- The platform gained one method (`all`) and one optional manifest field (`humanOnly`). No new
  container type, no table, no migration.
- Mail's address book is a walk over what is already mirrored, cached for five minutes and capped at
  30,000 messages per account. It is scoped to the account the caller named — `listByType` would have
  been every mailbox in the instance, which is not this user's to read.
- Two plugins now provide the same capability name, which the registry used to warn about and drop.
  Registration is per plugin rather than per container type, so a plugin declaring a capability on two
  of its own types is still one provider.
- An invitation that fails is a row with a reason on it, and pressing the button again retries exactly
  those rows: each result is written to the event before the next is attempted.
- Not done, and deliberately: replies. An acceptance arriving as mail or as a message is
  `calendar.readInvitation`'s side of the world, and reading `METHOD:REPLY` into `PARTSTAT` is the
  next step rather than part of this one. Nor are updates and cancellations — moving an invited event
  does not yet re-send anything, and the row still says when it was last sent.
