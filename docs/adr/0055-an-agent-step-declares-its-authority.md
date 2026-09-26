# ADR 0055 — An agent step declares its authority

- **Status:** superseded by [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-20

Amends ADR 0037, whose node kinds were "fixed", with a ninth. Builds on ADR 0035 (risk classes) and
ADR 0036 (the projection door).

## Context

ADR 0037's `analyze` calls a model with **no tools**: it reads text, fills a shape, and everything it
might cause is drawn on the canvas as the nodes wired after it. That is the right node for "summarise
this mail", and it is the wrong node for a whole class of task that people actually have:

> File this message under the right project.

Nobody can draw that. Which project is right depends on what the message says and what projects exist,
so the steps cannot be laid out in advance — and a graph of `search`, `branch`, `branch`, `branch` is
a worse answer than the one sentence above, if it can be written at all.

The assistant already does this. It has the operation registry, a tool loop, and ADR 0035's gate. What
it does not have is a way to be _invoked by a graph_ — and the reason that is not simply "call the
chat runtime from the runner" is authority. A chat runs while somebody watches it: `confirm` stops and
asks, and the person is there to answer. A workflow runs on a schedule at three in the morning. Handing
a model the whole registry with nobody watching is exactly the thing every other decision in this
product has refused.

ADR 0037's promise is the constraint to satisfy:

> a workflow's total authority is readable off the graph without running it

For every existing node that is true because the node _names_ what it calls. An agent step cannot name
it — that is the point of it. So either the promise is broken, or the node declares a **bound** and the
platform enforces it.

## Options

**Reuse `AgentRuntime` with a synthetic chat per run.** Everything already works: streaming, approvals,
compaction. All three are wrong here — nobody is watching the stream, there is nobody to approve, and a
step does not run for days. It would also litter the tree with a chat container per run, and leave the
`confirm` path reachable from an unattended context, which is the one outcome to avoid.

**An `operate` node bound to a new `run_agent` operation.** Least new machinery: the argument schema
becomes ports for free, and `classify` may raise the risk per call. It fails the promise above. A
node's risk word comes from its _template_, which is a constant, so a `run_agent` node configured to
write would draw itself "reads only" — the card would be lying about the one thing the card is for.

**A ninth node kind whose risk is derived from its configuration.** More code: a kind in the protocol,
a shape in the shared model, a loop in the runner, a form in the editor. It is the only option where
the authority is a property of _this node_ and therefore drawable on it.

**Confine by prompt.** Considered and rejected in one line, recorded because it is the tempting one: a
system prompt saying "only touch things under this folder" is a request. It is honoured by a
cooperative model and ignored by a confused one, and the difference is invisible until something has
been written where it should not have been.

## Decision

**A ninth kind, `agent`, whose configuration is its authority, and the authority is enforced by
filtering — never by asking.**

Two independent settings, because they fail differently:

|                         |                                                                           |
| ----------------------- | ------------------------------------------------------------------------- |
| **`authority: read`**   | Only `read` operations are offered. Nothing it can call changes anything. |
| **`authority: write`**  | `read` and `write` — ADR 0035's automatically-approvable class.           |
| **`reach: everything`** | Anywhere the owner can reach.                                             |
| **`reach: container`**  | One container and its subtree.                                            |

`shapeOf` derives the node's `risk` from `authority`, so the card says "reads only" or "changes
things" before the node has ever run, and the `container` input port exists only when the reach is
confined — where the planner also makes it _required_, because a confined step with nothing to be
confined to is an authoring error and not a wide step.

**`confirm` is refused, never parked.** A `write` agent that wants to delete something is told no and
told why, and goes on. Parking would mean waking somebody at three in the morning to approve
something a model decided to do, which is precisely what the class exists to prevent.

**Confinement is decided by the arguments that name a container**, using `container-model`'s
`containerNames` — the same closed set the editor uses to type a port as `container`, so there is one
place where "this string is a container id" is decided and the canvas and the gate cannot disagree.
Two rules follow:

- An operation with **no** container-valued argument cannot be confined and is not offered to a
  confined step at all. `remember` writes to a document that lives outside the tree entirely; there is
  no argument that would hold it anywhere.
- Every container argument an operation declares must be **supplied, and inside** — not "inside if
  supplied". That distinction is the whole rule and it was got wrong first: `search_containers`
  declares `container` as an _optional_ "restrict to this and everything beneath it" filter, so it
  passes the confinability cut, and a call that simply omits the argument searches everything the
  owner can read. The first confined step that ran did exactly that. Absence is a refusal.

The second rule is also what keeps a confined step useful rather than merely safe: it can still
search, because the search takes a container — it just cannot search outside its own.

Enforcement is in two places, and the prompt is neither: the tool list is cut down before the model
sees it, and every call is checked against its arguments before it runs (`workflows/scope.ts`). The
prompt describes the bound only so that a model does not spend rounds discovering it.

The loop is its own, small, in the runner — four rounds, the last with no tools — and shares with the
chat the only thing that matters: the same registry, the same `riskOf`, the same `OperationContext`.
A plugin that classifies a capability `confirm` is obeyed here without knowing this code exists.

## Consequences

**Easy.** The tasks that could not be drawn can now be one node, and the graph still says what that
node may do. A reader auditing a workflow sees "changes things" and, on the node, which container it
is confined to. Adding an operation to the registry adds it to every agent step of sufficient
authority, with no list to update.

**Hard.** What an agent step _will_ do is not readable off the graph — only its bound is. That is a
real weakening of ADR 0037 and the reason the bound is drawn rather than merely stored: a graph with a
`write`/`everything` agent in it is a graph whose author should look twice, and the card is what makes
them.

A confined step is meaningfully **less capable**, not just less dangerous: it loses everything that
cannot be pointed at a container (the assistant's memory), and everything it keeps has to be _told_
which container — including arguments the operation itself treats as optional, which will occasionally
refuse a call that would have been harmless. That is the right direction for the failure to point, and
it is a trade a person makes deliberately, in the panel, with the consequence written beside the
setting.

**Reversing it** means dropping the kind. `readGraph` already skips a node whose kind this build does
not know, so an older build opens a graph containing one and shows the rest, which is the same
behaviour it has for anything else it does not recognise.
