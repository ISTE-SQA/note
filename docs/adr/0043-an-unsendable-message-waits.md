# 0043 — An unsendable message waits, and goes exactly once

- **Status:** superseded by [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-19
- **Follows:** [ADR 0025](0025-an-unsent-message-is-a-container.md), [ADR 0042](0042-the-peer-in-the-middle.md)
- **Closes:** PLAN open work item 6 (`Idempotency-Key` is ignored by the platform)

## Context

[ADR 0025](0025-an-unsent-message-is-a-container.md) made a draft a container, so what you have
written survives everything. What it does not cover is the moment after: a person on a train presses
**Send**, and there is no network.

The draft is safe. The _send_ is not a thing that can be stored, because it is not content — it is a
call to a plugin's service, which is the one thing in this product that reaches somebody else's
server. Offline it can only fail, and "that failed" is the wrong answer to give somebody who wrote a
reply and meant it.

## Decision

**A send that cannot be made now is written down and made later**, by the desktop app, on its own.

- **Which actions may wait is the plugin's declaration**, in its manifest: `backend.deferrable`. Only
  the plugin knows what its action does — sending a mail is fine to do late and marking one read is
  not, and neither is derivable from the name. Across every first-party plugin the list is exactly
  three entries (`mail.send`, `mail.sendInvitation`, `rocketchat.send`), and a test says so, because
  each one is a message this product puts on somebody else's server.
- **The rule for the list is narrow.** An action is deferrable when doing it an hour later is the same
  act and nobody is waiting on its result. That excludes anything that reads (the answer would be
  stale), anything whose result the caller branches on, and anything carrying a **credential** — a
  secret sitting in a queue is a secret in one more place.
- **The answer is 202, not 200.** It has been accepted and it has not happened, and the shell says
  "waiting to send" rather than "sent".
- **The courier drains the queue in the main process**, on a timer and at startup, with no window
  open. Somebody presses Send, shuts the lid, and the message goes when the machine finds a network.
- **A network that is not there is a wait, not a failure**, however many times it has been tried. A
  4xx is the platform refusing, which it will go on doing: that stops, and is shown, with the draft
  untouched. A 5xx is tried again.
- **Order is kept per container**, and the drain stops at the first item that cannot leave — otherwise
  the second reply to a conversation would arrive before the first.

### Exactly once, which needed the platform to change

Every queued item carries an `Idempotency-Key`, generated when it was queued and reused for every
attempt. The platform now honours that header on `POST /api/plugins/:id/rpc`: the answer is recorded
against (user, key) and a repeat is answered from the record without the service hearing about it.

That closes a debt the SDK has been describing in a comment since Milestone 4 ("the platform does not
dedupe on `Idempotency-Key`, so we cannot retry a `POST`"). The case it exists for is not a client
that sends twice by accident; it is the one where **the answer was lost rather than the request** —
the mail went, the reply did not come back, and the retry would send it again.

It is a memo, not a lock: two calls with one key genuinely at the same time would both go through.
That cannot happen from an outbox, which is serial and lives on one machine, and building a
distributed lock for a case that does not arise would be a cost taken on for nothing.

## Consequences

**What this makes possible.** Writing and sending mail and chat on a train, and having it happen. A
queue that survives the window, the process and the machine. A refusal that is visible instead of a
message that silently never went.

**What it costs, and what people must be told.**

- **A queued mail carries the `Date` of when it went out**, not when it was written. That is SMTP's
  semantics rather than ours; the outbox shows the time it was written, and the settings section says
  so in a sentence.
- The proxy has to **read the body** of a plugin call to find the action's name — the one place it
  looks inside what it forwards. Narrowed to `POST /api/plugins/:id/rpc`, and only after the request
  could not be made.
- **A reachable server must never end up with a send in the queue**, so the queue is only reached
  after a forward has actually been attempted and failed. The cost is that a failing send is tried
  once against the network before it is written down.
- Reactions, read receipts and marking a mail read are deliberately **not** on the list. They are
  cheap, they are ambiguous three days later, and [ADR 0035](0035-what-the-agent-may-do.md) already
  treats them as pushes.
