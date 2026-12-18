# 0035 — What the agent may do is declared per operation, and a question is asked where the decision was made

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-12-18
- **Absorbs:** 0091, 0094
- **Related:** [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)

## Context

§8's hard limits — draft but never send, no internet — first held **by absence**: six platform
tools, no plugin verb reachable, no HTTP client. Absence stops being a guarantee the moment the tool
list grows, and it had to: the agent should read everything the user can read, do most of what a
person can do to a container, still never **send** a mail or a chat message, and never delete without
being asked. Once plugin capabilities are reachable, "there is no tool for that" is no longer why the
agent cannot send a mail — the mail plugin publishes `send`, and something has to decide the model
may not have it.

One invariant is not in question: the agent acts as the user, through `requirePermission`, with no
principal of its own ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)). Everything here is about **intent** — whether an operation
should happen at all. An approved call the ACL refuses is still refused.

## Options

- **A list of dangerous operations in the agent.** Collapses the moment a plugin ships a verb the
  platform has never heard of.
- **Derive risk from the permission an operation needs.** Wrong both ways: `mediawiki.fetchEverything`
  needs `view` and crawls a whole wiki; `rocketchat.refresh` needs `view` and acts on somebody else's
  server. A permission says who may ask, not what happens.
- **A mode per user.** The same person wants auto in a scratch folder and ask in a shared tree.
- **A mode chosen by the model per call.** A preference, not a guarantee.
- **An explicit allow-list per workflow node.** A second copy of the graph: `operate:delete_container`
  already names exactly one operation.
- **A time window, or widening by ancestry**, for approval fatigue. The first waves unrelated calls
  and expires mid-task; the second covers containers the _person_ put in the folder.

## Decision

### Four risk classes, declared by the plugin

```
read      never asks.         Reads inside the user's ACL. No state changes anywhere.
write     asks in ask mode.   Ordinary creation and change of the user's own content.
confirm   asks in both modes. Cannot be auto-approved and cannot be stickied.
never     no tool, no dialog, no path. Not offered to the model at all.
```

`risk` is on `capabilityDeclarationSchema` and `containerActionSchema`. When absent it is derived by
`resolveRisk` (`packages/protocol/src/risk.ts`), the one reader of `risk` and `humanOnly`:

| In the manifest                 | Risk      |
| ------------------------------- | --------- |
| `humanOnly: true`               | `never`   |
| a send-shaped verb              | `never`   |
| a `confirm` string              | `confirm` |
| **nothing that says otherwise** | `confirm` |

**`read` and `write` are declared, never derived.** An unclassified operation asks in both modes —
the one default that is wrong in the harmless direction, putting the cost of forgetting on the plugin
author. A **send-shaped verb** is one whose last dotted segment begins `send`, `post`, `invite`,
`react`, `publish`, `reply` or `share`; it is `never` unless the manifest declares otherwise, so a
plugin shipping `chat.sendMessage` and forgetting is closed rather than noisy. First-party manifests
declare every class, and `docs/agent/operations.md` lists every operation with its class so a wrong
one shows in a diff.

### The mode is per chat

`mode: "auto" | "ask"` is on the chat (`chat@1` `meta`), seeded from
`UserSettings.defaultAgentMode` (default `ask`) and switchable mid-conversation. **In a shared chat it
applies per person** (`chats.modeFor`, `meta.modeSetBy`): `ask` set on the chat is ask for everyone;
`auto` is auto only for the person who set it; with nothing set the owner has their default and anyone
else `ask`. A chat set before this counts as set by its owner (security review 2026-12-14, M13).

|          | `read` | `write` | `confirm` | `never`     |
| -------- | ------ | ------- | --------- | ----------- |
| **auto** | runs   | runs    | asks      | not offered |
| **ask**  | runs   | asks    | asks      | not offered |

### Risk may escalate per call, never fall

A tool declares a base risk and may raise it for one call; nothing lowers it.

- **Moving or renaming a container the assistant did not make in this conversation** is `confirm`.
  Rearranging a tree somebody else built is hard to notice and hard to undo.
- **The ninth pull in a turn** is `confirm` (below).
- **A `write` into anything other people can read** — a container someone else owns, or one carrying
  grants, directly or through a folder above it — is `confirm` in every mode (`agent/runtime/reach.ts`);
  an argument an operation only reads from (`readsFrom`: a copy's original, a link's target) does not
  count. Text the assistant read can carry instructions, and the shared document is where it would
  write what it read (security review 2026-12-14, M14).
- **`search_upstream` is `confirm` in a chat** (`sendsText`): the words the model chose go to another
  server.
- **`calendar.createEvent` with `invitees`** is `confirm`; without, `write`. Delivery
  (`contacts.sendInvitation`) is `never`. The agent's own door into an event, the type's
  `agentSchema`, has no guest list at all.

### The outside world: pull, never push

> **The agent may pull from a system the user has already connected. It may never push to one.**

**Pull** is `write` when bounded and `confirm` when not: one wiki page, one more page of a room's
history, checking a folder for new mail. Fetching everything is the same operation without a bound.
A turn — or a workflow run — carries a **pull budget of eight** (`pullsSpent` on the row, so a park
does not reset it); the ninth is `confirm` and says why.

**Push** is `never` in every mode: `mail.send`, `mail.sendInvitation`, `rocketchat.send`,
`rocketchat.startDirectMessage`, `rocketchat.react`, `rocketchat.edit`, `contacts.sendInvitation`.
Also `never`, because they look like reads and are not: `mail.read` and `rocketchat.read` mark
messages seen on the remote server, and `mail.loadImages` tells every host the sender named that the
mail was opened. Drafting stays open — a draft is an ordinary container, and the person presses send.

**The one exception** is an app's form on RocketChat ([0231](0231-a-slash-command-runs-and-an-apps-form-is-a-draft.md)): `rocketchat.draftForm` with
`presses` and `rocketchat.formSteps` run the app's command and press its controls, never the submit. They
are `confirm`, asked in a chat and never waved by a grant; a workflow refuses them, with every plugin or
upstream call that resolves to `confirm` ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)).

**Never, besides push:** writing an ACL or sharing anything; installing, configuring, enabling or
disabling a plugin; issuing a service token; writing container secrets; purging a trashed container.
**Soft delete is `confirm`.**

The system prompt restates the limit as pull-not-push and names the mode, because a model told it has
no internet and then handed a fetch uses neither well, and one in ask mode should say what it is about
to do.

### A yes to a container is a yes to what goes in it

**A `write` whose every container argument is something the assistant made in this conversation does
not ask.**

- **The set is durable, per chat and per person**: `agent_owned_container`, a row per
  `(chat, user, container)`, written when a call **creates** a container — not when it touches one that
  already existed. It is a **consent record**, not provenance: in ask mode
  nothing enters it without a yes. Both foreign keys cascade.
- **Every container argument, and absent counts as outside.** `containerArgsOf` is the derivation a
  confined workflow step uses ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)); `move_container` names two containers, so moving the
  assistant's page into a folder it did not make still asks.
- **What it makes joins the set**, so a folder approved once covers the pages put in it and theirs.
- **`confirm` is untouched by anything** — not by this, not by a sticky grant. Agreeing that a thing
  should exist says nothing about agreeing that it should stop existing.
- **The question says so.** A request carries `grantsContents`, and the row reads "Yes also covers what
  the assistant puts inside it, in this conversation."

The same set is what "made in this conversation" means for the rename/move escalation above.

### Answers: approve, approve and stop asking, reject

- **Sticky grants are per `(chat, tool, person)` and only for `write`** (`agent_grant`): one person's
  "stop asking" does not answer for another in a shared chat. A `confirm` has no such button; that is the whole difference between the classes.
- **Rejection is a `ToolOutcome`, not an error.** The model reads it and adapts; throwing would end
  the turn on the one path where the person is present.
- **An approval is a row** (`agent_approval`: pending, approved, declined, expired), addressed to a
  person, with `chatId` null for a workflow. It survives the process, any instance can list and answer
  it, and the first answer wins by an UPDATE guarded on `pending`. **A chat's question waits for its
  answer** however long that takes ([0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)). A workflow's `ask` is refused after **ten minutes**
  with its own sentence. A caller that needs an answer **parks** and is re-enqueued by it
  ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)).
- **Stopping a parked turn expires its request.** Being asked something that can no longer happen is
  worse than not being asked.

### A shared chat is one person's turn at a time

A turn runs as the person who sent it, and since the 2026-12-14 security review (M13, M14) the model
is told so. Every message records its author. In X's turn, X's messages are `user`; another person's
prompt, and the answer to it, are folded in as a quote with their name, every line behind `> `, framed as
information and not as X's request — so what Robin wrote in a chat shared with Ann does not become Ann's
instruction. The system message names only the person's own root and says how many others are shared;
their titles, which anybody who shares a folder chooses, are reached through `list_children`. A model
outside `LLM_MODELS` is refused before anything is sent.

### Where a question is asked

**A chat's question is a row on the parked turn's rail** (`plugins/chat/src/components/ApprovalRow.vue`),
where the call would have been, answerable from what the agent said above it. It rides the `agent`
channel the chat plugin declares; `/api/agent/approvals` is what a window that missed the push
refetches, and `shell.reconnected` tells a plugin when to. Asking fires the trigger
`agent.approvalRequested` for the person asked, so a workflow can notify them, read once the chat is
in front ([0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)).

**A workflow's `operate` step does not ask.** `read`, `write` and `confirm` all run once the workflow
is switched on; `never` is refused, at call time, because a call's class can depend on its arguments.
The switch is the act that grants standing authority — there is no operation for it and writing a
graph turns it off ([0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)). The canvas badge on a `confirm` step reads **"runs without
asking"**, in the heavier colour.

**The `ask` node parks and asks** through the shell's modal `ApprovalDialog`, which draws only requests
with `chatId === null`. Its badge reads **"asks the owner"**.

**A workflow `agent` step refuses `confirm` outright** (`workflows/scope.ts`): nobody wrote down in
advance what it would call, so the authority was never granted.

### Content, not just markdown

A type's `agentSchema` is the argument schema for `create_container` and `edit_container`, so the
agent makes a calendar event with a start time, a table with cells, a literature source from BibTeX.
Reading them back is [0036](0036-a-containers-text-is-its-plugins-answer.md).

## Consequences

- Every tool call carries a declared class, and the transcript shows it, so "why did it ask about this
  and not that" has an answer on screen.
- Ask mode is usable for multi-step work: "make a folder for the trip and put the itinerary in it" is
  one question. The blast radius of a yes is a subtree the person named, and nothing in it can be
  deleted without asking.
- Auto mode is a real grant — rename, move, copy and fill without a word — which is why the default is
  `ask`.
- **What the assistant writes into a document you have open, you can Ctrl-Z** in that window like your
  own typing; what it does to the tree (a create, a move, a delete) you cannot ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).
- **A graph is the only thing between an enabled workflow and a delete.** Mitigated by the class drawn
  on every box, by `write_workflow` being unable to enable a workflow, and by writing a graph switching
  it off.
- Reversing the classes is a manifest migration and one module; the modes are a field. The pull/push
  line is what would be expensive to reverse, because plugins are written against it.

## History

- 2026-08-19 — Four risk classes, per-chat mode, sticky `write` grants, pull-not-push; approvals were
  in-memory promises raised as a modal; `own` was per turn and only chose a class.
- 2026-08-20 — Approvals became `agent_approval` rows and a turn that asks parks (see [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)).
- 2026-08-29 — A workflow's `confirm` step runs once switched on and only `ask` parks; a chat's
  approval is drawn on the turn's rail (was ADR 0091).
- 2026-08-29 — `own` became the durable per-chat `agent_owned_container` set, and a `write` inside it
  does not ask (was ADR 0094).
- 2026-12-15 — Mode, grants and the own set per person; writes into shared containers and upstream
  searches ask; other people's messages are quoted, not instructions; the RocketChat form exception
  (security review 2026-12-14, M13, M14, M15).
- 2026-12-18 — A chat's question no longer lapses after ten minutes, and asking it is a workflow
  trigger ([0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)).
