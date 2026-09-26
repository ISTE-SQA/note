# ADR 0063 — An outbound read is a pull

- **Status:** superseded by [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-25
- **Corrects:** [ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) — one sentence of its Decision
- **Constrained by:** [ADR 0035](0035-what-the-agent-may-do.md)

## Context

[ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) opened two doors on a mirror:
`container.search`, which asks the system behind it what it has, and `container.mirror`, which turns
one answer into a container. Its Decision says of the first:

> `container.search` is `risk: "read"` — it reads a system the user has already connected, changes
> nothing there, and is exactly the kind of fetch ADR 0035 permits.

That was written before the assistant could call either of them. Building that call is what showed the
sentence to be wrong — not about what is permitted, which is unchanged, but about what class it is in.

[ADR 0035](0035-what-the-agent-may-do.md) defines 🟢 `read` as "reads inside your permissions, changes
nothing, **anywhere**", and the four platform reads that carry it share a second property their own
file states plainly: they cannot reach outside the deployment. It then states the rule that actually
governs this case, above the table rather than in it:

> The assistant may pull from a system you have already connected. It may never push to one.
> **Pull** — 🔵 when bounded, 🟡 when not. A turn has a budget of 8 bounded pulls.

An upstream search is a pull that happens to write nothing. Reading it as 🟢 because of what it does
_here_ misses what it does _there_.

## Options

**Leave it 🟢, as 0062 said.** Simple, and consistent with the letter of the table: nothing changes,
so nothing is asked. It also means an assistant may query somebody's mail server, chat server or wiki
without limit and without spending anything — "search the server" in a loop is `fetchAll` spelled
slowly, which is the exact failure the pull budget exists to prevent. The mirrors' own bounded actions
(`refresh`, `history`, `page`) are already 🔵 for this reason, and a search is a larger request than
`refresh`.

**Make it 🟡.** Always asks. Defensible for a call that leaves the building, and wrong in practice: the
assistant would stop for approval on the one question — "is it in the mail, or only on the server?" —
that it should be able to answer while looking something up, and a dialog per search is a dialog
people learn to click through.

**Make it 🔵, and spend a pull.** Runs in auto mode, asks in ask mode, and the ninth call in a turn
escalates and says why. The same treatment `refresh` and `history` already get.

## Decision

**A call that leaves this deployment is a pull, whatever it changes.** `search_upstream` and
`mirror_upstream` are 🔵 and each spends one of the turn's eight; past the eight they escalate to 🟡
with the reason in the approval. ADR 0062's sentence is corrected to that, and nothing else in it
moves: the permission the platform checks is still `view` for a search and `edit` for a mirror, and
the browser's panel is unaffected — a person typing in a search box is not an assistant in a loop.

The general rule, stated once so the next case does not have to be argued: **🟢 is for reads that
cannot reach outside the deployment.** A read that can is a bounded pull. The cost of an outbound read
is not measured in what it changes — it is somebody else's API budget, somebody else's logs, and an
account that can be rate-limited.

## Consequences

**What this makes easy.** One sentence decides the class of every future door of this shape, and the
budget that already exists does the work. An assistant that searches a mail server eight times in a
turn is asked about the ninth, in the same words as every other pull.

**What it costs.** An upstream search is not free to the assistant, so a turn that spends its budget
on `refresh` has less left for searching. That is the budget working rather than a limitation: they
are the same resource — somebody else's server — and pretending a search is not one would let a turn
make sixteen outbound requests while accounting for eight.

**What would have to change to reverse it.** The `classify` in `agent/operations/upstream.ts` and the
rows in `docs/agent/operations.md`. Nothing else reads the class.
