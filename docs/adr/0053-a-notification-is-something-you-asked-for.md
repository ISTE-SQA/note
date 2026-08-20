# ADR 0053 — A notification is something you asked for

**Status:** accepted · **Date:** 2026-08-20

Amends Note.md §9, which described notifications as plugin-driven. Builds on ADR 0037 (a workflow is
a typed graph over the same operations the agent has).

## What was wrong

§9 gave every installed plugin an emit API and left the decision of _when_ to use it to the plugin:

> Plugin-driven: a plugin emits `{ userId, containerId, kind, title, body, actions }` through the
> platform.

The permission model around it is sound — a service may only notify somebody about a container it
owns the type of and they can read — and it answers the question "may this plugin address this
person". It does not answer the one that matters to the person: **should anything have been said at
all.** That was decided by whoever wrote the plugin, and it was decided the same way it is decided in
every product that ends up with a notification centre nobody opens: whenever the author thought their
own feature was interesting.

The centre had three emitters, and each of them is a good illustration of the failure:

- `mediawiki.fetch` and `rocketchat.fetch` — a bulk fetch the user started, telling them it had
  finished. The user is already watching the tree fill in. The line arrives after they have stopped
  caring, and never arrives when they are still watching.
- `workflow.approval` — the platform telling somebody that a workflow was waiting for them, beside an
  approval that is already durable, already pushed over the socket, already refetched by
  `GET /api/agent/approvals` on every reconnect, and already shown in a modal over everything.

None of the three was asked for. The mute settings were the only remedy, and a mute is a thing you
reach for after being interrupted — the design conceded the interruption and offered to undo it next
time.

## The decision

**Nothing in this platform creates a notification unless the user built the thing that creates it.**

Concretely: the only caller of `NotificationService.emit` in the product is the workflow runner's
`notify` node (ADR 0037), placed on a canvas by the person who will receive it. A fresh instance
notifies about nothing, forever, until somebody draws a graph that says otherwise.

The emit API, the ACL around it, the dedup key, the mutes and the `notify` channel all stay exactly
as they were. This is not a change to the mechanism; it is a change to who is allowed to decide, and
the answer is the recipient.

## Why the API stays

Deleting `POST /api/notifications` would be the tidier-looking version of this decision and it would
be the wrong one. The route is how a _workflow_ reaches a person, and workflows are the point. It is
also the seam through which a plugin will one day offer something a workflow can trigger. What was
wrong was never that a plugin _could_ emit — it is that a plugin emitted **on its own initiative**,
and no API shape prevents that; only a rule does.

So the rule is written here rather than enforced by a missing route, and the enforcement is review:
a plugin that calls `client.notify` outside a path the user explicitly triggered is a bug, and
`docs/agent/operations.md` is where a capability that wants to notify gets argued about first.

## What it costs

A bulk fetch of a wiki or a room now ends in a log line and nothing else. That is a real loss for the
one case where somebody starts a two-hour fetch and walks away, and it is recoverable in the way this
ADR says everything should be: a workflow with a trigger on the site and a `notify` node. The cost is
that the user has to build it; the benefit is that only the users who want it have it.

`workflow.approval` loses nothing at all — see the list above, the approval was never delivered by
the notification.
