# ADR 0075 — A new subscriber is told who is already here

- **Status:** accepted
- **Date:** 2026-08-26
- **Follows:** [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md) — presence is about the container's
  _content_ document, which is why the snapshot rides that subscription and no other

## Context

Presence was a pure relay. A client publishes `{channel: "presence", type: "awareness"}`, the hub
sends it to whoever is already subscribed to that container's content document and puts it on the bus
for the other instances, and **retains nothing**.

The consequence is one sentence long and easy to miss: a peer who opened a document and stopped
moving is invisible to anybody who arrives afterwards. Their cursor appears the moment they next type
and not before. Nothing in a test noticed, because a test always moves — the two-client sync test
publishes an update immediately.

`PLAN.md` §13.2 item 20 carried it, and the user's answer was "fine I guess, but feel free to
improve".

## Options

### Where the state lives

**In Postgres.** Rejected. It is a fact about who is looking _right now_, it is worthless a minute
after a restart, and it changes on every cursor move: a write per keystroke, per person, for
something that must never outlive the socket that produced it.

**In memory, per instance, retained as it is relayed.** Chosen. Every instance already sees every
presence frame — its own clients' directly, everybody else's over the bus — so retaining what it
relays gives each instance the whole room without any new traffic. Whichever instance a new
subscriber lands on can answer.

### What stops a ghost

Three ways a peer stops being present, and they need three answers:

- **They unsubscribe or close the socket.** `left` is announced already; it now also deletes the
  retained entry.
- **The instance holding them dies.** Nobody announces anything, because the thing that would have is
  gone. This is what the **TTL** is for: an entry older than five minutes is dropped rather than
  served, checked when a snapshot is built, which is also the only cleanup this needs.
- **The list grows without bound.** Capped at fifty peers per container, oldest first — a document
  with fifty people looking at it is one where the fifty-first cursor is not the problem.

Five minutes is the compromise: longer than a person is likely to sit still in the middle of an edit,
much shorter than a stale name is tolerable.

### When it is sent

After `subscribed`, to that connection only. Before it, a client keying its peer list by subscription
would have nowhere to put them; to everybody, it would be the room re-announcing itself to itself.

**And the client clears its peers on `subscribed`.** That is the other half of the same fix: a
reconnect re-subscribes, the server answers with the room as it is _now_, and anything held from
before the gap — a peer who left while the socket was down — would otherwise keep a cursor for ever.

## Decision

1. `SyncHub` retains the last presence frame per `(containerId, clientId)` with a timestamp, in
   memory, written by both the local publish path and the bus relay.
2. `left`, an unsubscribe and a closed socket delete the entry.
3. On subscribing to a content document, the connection is sent every retained peer that is not itself
   and not older than five minutes; expired entries are dropped while the snapshot is built.
4. The client empties its peer list when a subscription is confirmed.

## Consequences

- Opening a document shows the people already in it, rather than the people who happen to move next.
- Memory is bounded by (containers being watched × 50) presence frames on each instance, and released
  when the last peer leaves.
- A peer whose instance vanished lingers for at most five minutes in a snapshot, and never in a live
  relay.
- Two tests in `crdt.integration.test.ts` now say so: one that a late subscriber is told about an
  early one that never moved, and one that a peer who has left is not announced to anybody.
