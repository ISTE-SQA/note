# ADR 0091 — An approval belongs where the decision was made

- **Status:** superseded by [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Amends:** [ADR 0035](0035-what-the-agent-may-do.md) — the risk classes stand; _when_ and _where_
  `confirm` is put to a person does not
- **Amends:** [ADR 0037](0037-a-workflow-is-a-graph-over-the-same-operations.md) — item 3's "a node
  that needs a person parks" now describes the `ask` node only
- **Follows:** [ADR 0055](0055-an-agent-step-declares-its-authority.md) — an `agent` node
  already refuses `confirm` rather than asking, and this makes that the general rule rather than the
  exception

## Context

Two complaints, a week apart, that turned out to be the same one.

**A workflow that could not run unattended.** A graph with `delete_container` in it — the whole point
of "tidy the drafts folder every Sunday" — parked on the first run and raised an approval. Ten minutes
later the request lapsed, the run came back refused, and the workflow reported that it had finished.
Nobody was awake. The step was `confirm`-class, and `runner.ts` said so out loud: "there is no
workflow mode, so `confirm` always asks", because "it ran while I was asleep and I would have said no"
is the outcome the class exists to prevent.

**A dialog that covered its own answer.** In a chat, the same class raises a modal over the whole
application. "Delete “Q3 notes”?" is answerable from what the agent said it was doing two paragraphs
above — and the dialog is on top of exactly that. People dismiss it to read the transcript, which the
dialog reads as a no.

The common cause is that both treat `confirm` as a question that arrives from nowhere, addressed to a
person in the abstract. It is not. It arrives from a specific decision somebody already made, and it
should be put where that decision is legible — or not put at all, where it has already been answered.

## Options

### When a graph's step is approved

**At every run** (what it did). Defensible on paper and unusable in practice: the thing being asked
about is not new information. The person chose `delete_container` out of the picker, wired its
argument, gave the graph a trigger and turned the workflow on — four deliberate acts, on a canvas that
draws the class on the box in words precisely so that a graph's authority is readable without running
it (ADR 0037). Asking again at 03:00 re-poses a question that was answered on the canvas, to somebody
asleep, and the ten-minute lapse then answers it wrongly.

**At authoring time, by an explicit list of allowed operations on each node.** Considered, and it is
what the report asked for in words. Rejected as a second copy of the graph: the node _is_ the
allow-list. `operate:delete_container` names exactly one operation, and a list beside it saying
"delete_container is allowed" can only ever agree with it or be wrong.

**When the workflow is switched on.** Chosen. The switch is the one act that grants standing
authority, which is why there is no operation for it in any mode (`docs/agent/operations.md`) and why
writing a graph switches it off. Everything the graph names runs; `never` is still refused, and still
refused at call time, because the class of a call can be a fact about its arguments.

The `agent` node is not covered by this and does not change. Nobody wrote down in advance what it
would call, so `scope.ts` goes on refusing `confirm` outright — which is the same principle, not an
exception to it: the authority was never granted, so the call is rejected rather than queued.

### Where a chat's question is asked

**Over everything, as it was.** ADR 0035 chose a modal because an approval is addressed to a person
and the turn behind it is blocked wherever they are looking — and, crucially, because a _workflow_
could raise one with no conversation anywhere near it. There had to be a surface guaranteed to reach
somebody.

**On the turn's rail.** Chosen. The first half of that argument is still true and the second half
stopped being true above: with operate steps no longer asking, every remaining request that names a
chat is a tool call in a turn somebody is watching. The rail already draws what the turn did, in
order, and the question belongs in the row where the call would have been. It does not cover the
transcript; it is part of it.

**The `ask` node keeps the dialog.** It is the one step left that stops a run on a person, and it is
somebody having explicitly drawn "put this to me before carrying on". It has no chat, no tab and
nothing on screen it belongs beside, so a modal is genuinely the right shape: the only thing it can
interrupt is the session.

## Decision

1. `runner.ts`'s `runOperate` no longer parks on `confirm`. `read`, `write` and `confirm` all run;
   `never` is refused with the sentence it already had. `NodeOutcome.park` is set by `runAsk` alone.
2. The canvas says so: a `confirm` node's badge reads **"runs without asking"** in the heavier colour
   — it is still the class worth noticing — and an `ask` node reads **"asks the owner"**, from its
   kind rather than from its class.
3. An `ApprovalRequest` whose `chatId` is set is drawn by the chat plugin, on the rail of the turn
   that is parked (`plugins/chat/src/components/ApprovalRow.vue`). The request rides the `agent`
   channel the plugin already declares, the answer goes back on it, and `/api/agent/approvals` is what
   a window that missed the push refetches.
4. The shell's `ApprovalDialog` draws only requests with `chatId === null`. `currentApproval` filters;
   `pendingApprovals` still holds everything the socket says, because both readers want the same list.
5. `ShellEventMap` gains `shell.reconnected`, emitted whenever the platform socket enters `open`. A
   plugin holding pushed state needs the same refetch hook the shell has, and had no way to ask for
   one.

## Consequences

- A workflow with a `confirm` step in it runs on a schedule, which is what a workflow is for. The
  authority it runs with is exactly what its boxes say, granted once by the switch.
- **A graph is now the only thing between an enabled workflow and a delete.** That is the cost, stated
  plainly. It is mitigated by the three things that were already true — the class is drawn on every
  box, `write_workflow` cannot enable a workflow, and writing a graph switches it off — and it is why
  point 2 keeps the badge rather than dropping it.
- The ten-minute park lifetime and the whole resume path stay, for the `ask` node. Nothing about
  durability changes; there is simply one caller instead of three.
- A chat's approval no longer follows the person into another tab. It is in the conversation it
  belongs to, and the notification centre is what says a turn is waiting elsewhere.
- Two components draw approvals instead of one. They are two different situations wearing two
  different shapes, and the shared part — the three answers and what `stickable` means — is a handful
  of lines in each rather than a component with a mode.
