# 0037 — A workflow is a typed graph over the same operations the agent has

- **Status:** accepted — built 2026-08-20; see "What was built, and what changed" at the end
- **Date:** 2026-08-19

## Context

`Note.md` §8.2 asks for workflows: authored in a vue-flow canvas, a workflow _is_ a container,
triggers declared by plugins feed condition and transform nodes which feed action nodes, executed
server-side on the job queue with an observable run history. Nothing of it exists — the triggers
`mail.received` and `rocketchat.message` are declared in two manifests and read by no code — and it is
the largest unstarted block in `PLAN.md`.

The request that prompts this record sharpens §8.2 in a way worth writing down before anything is
built. A workflow is wanted **not** as a second, weaker agent, but as the thing that makes an agent
predictable: _summarise an incoming mail_ is a good task for a model and a bad thing to leave to one,
because what makes it useful is that it happens the same way every time. So the graph is where a
person controls the steps — and, explicitly, **what the agent is allowed to do at each step**, which
is a per-node grant rather than a global mode.

And the graph carries **data**, not only control. An `analyze` step takes an input container, a system
prompt and a declared output shape, so that what it produces is structured — fields a later step can
branch on, write into a container's config, or put in a message — rather than a paragraph the next
step has to parse. The same applies to edits: a step that changes a container is configured with what
it changes and with what.

This record does not build any of it. It fixes the model, and — the part that matters now — it names
what the platform must grow **anyway**, so that the agent work happening today (ADR 0035, ADR 0036)
lands in a shape a workflow runner can reuse instead of one it has to work around.

## Options

### What a workflow node calls

1. **Its own action library.** A node type per thing a workflow can do, written for the runner. Fast
   to start, and it forks: the agent's `create_container` and the workflow's create-container node
   drift, they classify risk differently, and a plugin that publishes a capability has to be adopted
   twice.
2. **The agent's tools, by name.** One library, reused. Requires that a tool stop being a closure over
   a chat and become a described operation with an argument schema, a result schema and a risk class —
   which ADR 0035 already needs for the approval dialog and ADR 0036 already needs for the projection
   door.
3. **A node is a small agent turn.** Every node is a prompt. Maximally flexible and it gives up the
   thing being asked for: a graph whose steps are prompts is not more predictable than one prompt.

### How data moves

1. **A shared mutable bag** the nodes read and write by key. Easy, untypeable, and every graph becomes
   a set of conventions about key names that only its author remembers.
2. **Typed ports and edges.** A node declares input ports with schemas and output ports with schemas;
   an edge is only connectable when the shapes agree. The editor can then refuse a wrong wire at
   author time rather than at three in the morning.
3. **Everything is a container.** Steps pass container ids and nothing else. True to the platform and
   far too coarse: "was this mail an invoice, and for how much" is two fields, and making them a
   container each turns a decision into filing.

## Decision

### One operation layer, three callers

The unit is an **operation**: a name, an argument JSON Schema, a result JSON Schema, a risk class
(ADR 0035), and a run function. Platform operations (`create_container`, `read_container`,
`move_container`, …), plugin capabilities (`calendar.createEvent`, `table.fromCells`) and plugin
container actions (`mediawiki.page`, `rocketchat.history`) are all operations and are described the
same way. Three things bind to that one registry:

- **the agent**, which turns operations into LLM tool specs and applies the chat's mode;
- **a workflow node**, which binds an operation's arguments to its input ports;
- **the shell**, which already calls capabilities and actions from menus and keeps doing so.

This is option 2, and it is the load-bearing decision here: everything else in this record is cheap if
the registry exists and impossible if it does not.

### Nodes are typed, and so are the wires

A node declares input and output ports with JSON Schemas; an edge connects two ports whose schemas are
compatible; the editor refuses the rest. The node kinds, at the level of detail worth fixing now:

| Kind          | Takes                                                                                          | Gives                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **trigger**   | a plugin-declared trigger and its configuration (`mail.received`, filtered)                    | the container that fired it, and whatever the trigger's own schema carries |
| **read**      | a container                                                                                    | its text projection (ADR 0036), its config, its children                   |
| **analyze**   | a container or text, a system prompt, a model, **and an output JSON Schema the author writes** | one object of that shape, guaranteed                                       |
| **operate**   | any operation from the registry, arguments bound from upstream ports                           | the operation's declared result                                            |
| **branch**    | a value and a condition over it                                                                | control, one way or the other                                              |
| **transform** | a value and a pure expression                                                                  | a value                                                                    |
| **ask**       | a question, a value to show                                                                    | a person's answer — the node that exists so a graph can stop               |
| **notify**    | a kind, a title, a body, a container                                                           | nothing                                                                    |

`analyze` is where the model lives, and it is deliberately narrow: it reads, it decides, it fills a
shape. It calls no tools. A step that needs to _act_ wires `analyze`'s output into `operate`, where
what may happen is configured in the graph and visible on the canvas — which is the whole difference
between a workflow and a prompt that says "and then file it somewhere sensible".

### Authority is per node, declared on the canvas

Every `operate` node names one operation, so a workflow's total authority is readable off the graph
without running it. On top of that, the runner applies ADR 0035 unchanged:

- `never` operations are not offered by the node picker at all;
- `confirm` operations require an **ask** node upstream or run with `mode: "ask"` on the node, and the
  question reaches the owner through the notification centre — a workflow runs with no browser open,
  so an approval must survive being ignored for an hour and must not block the queue while it waits;
- `write` runs, and the run history records it.

A workflow therefore cannot be a way to launder authority the agent does not have. It is the same
gate, asked earlier: at author time, on a canvas, by the person who owns the graph.

### A run is observable and a workflow is a container

Both from §8.2 and unchanged: the graph is a container (shared, ACL'd, exported like anything else);
runs store inputs, per-node outcomes, operation calls and errors — but not `analyze`'s internal
reasoning, which is transcript, not record.

## What the platform must grow first

This is the part that is actionable today. In dependency order, and every item is wanted for the agent
on its own terms — the workflow is what makes the shape non-negotiable rather than what motivates it.

1. **The operation registry** (ADR 0035's classes, given a home). A tool stops being
   `{ spec, run }` in `agent/tools.ts` and becomes `{ name, args, result, risk, run }` in a registry
   the agent reads. **Blocks everything.**
2. **A result schema on every operation.** The agent needs only a string today, because a model reads
   prose. A workflow needs a shape. Declaring both — a `detail` for the transcript and a typed
   `result` — costs one field per tool now and cannot be retrofitted cheaply once plugins depend on it.
3. **The projection door** (ADR 0036). `GET /api/containers/:id/text` is a `read` node's whole
   implementation.
4. **Structured output from the provider.** `analyze` is a provider call constrained to a JSON Schema.
   `agent/provider.ts` has tool-calling and no response-format path; LiteLLM exposes one. Building it
   now also gives the chat something it wants — a settled turn that names the containers it touched.
5. **Triggers, delivered.** `manifest.triggers` read at install, an event bus the two mirrors already
   have the events for, and a subscription table. Until this exists §8.2 has no way to start.
6. **Approval that is not chat-shaped.** ADR 0035's approval must be addressable to a _person_ and
   answerable from the notification centre, not only from a chat composer. Building it chat-only is
   the one decision here that would have to be undone.
7. **A per-node budget**, from the same accounting as ADR 0035's pull budget. A graph on a timer is
   where an unbounded fetch stops being a bad afternoon and becomes a bad month.

Items 1, 2, 3, 4 and 6 are on the agent's own path. Only 5 and 7 are workflow-specific.

## Consequences

The agent and workflows stop being two features and become one mechanism with two front ends, which is
what makes "the agent may never send a mail" a sentence with one implementation instead of two.

The cost is paid up front and by the agent: a tool is more work to declare than a closure, and the
result schema is a field nobody needs until the runner exists. That is accepted deliberately — the
alternative is discovering at M10 that six tools and eleven manifests have to be rewritten.

This record was **proposed**, not accepted, because nothing had been built against it. The parts that
would have been expensive to get wrong were the operation registry's shape and the decision that
approval is not chat-shaped; both were built first, under ADR 0035, and this is the reason they were
built the way they are. Both held.

## What was built, and what changed (2026-08-20)

The whole of it: the typed model in `packages/container-model` (`workflow-*.ts`), the runner and the
trigger subscriptions in `packages/server/src/workflows/`, and the canvas in
`packages/client/src/components/workflow/`. `workflow` is a **core container type**, like `chat` and
for the same reason — its runner calls the operation registry as the person who owns the graph, which
is the user's whole ACL, and §2.4 says no plugin may ever be handed that.

Four things differ from what is written above. Each was forced by building it.

**`branch` and `ask` carry their value through.** The table says a branch "gives control, one way or
the other". Control alone cannot express the shape every real graph has — find-or-create: search, ask
whether anything was found, and either use what you found or make one. The two arms have to deliver a
container id to the _same_ input, and bare control has nothing on the wire to deliver. So `then` and
`else` carry the value the branch was given, exactly one of them fires, and everything downstream of
the other is skipped. It is still control; it is control with the value attached.

**A control input accepts any output.** A control input asks one question — did this happen? — and
every port can answer it. A control _output_ still connects to nothing else, because it carries no
value. The asymmetry is what lets a branch's arm order the next step without pretending its value is
an input to it.

**Ports are named shapes, not JSON Schemas.** "An edge is only connectable when the shapes agree" is
implemented as seven named types (`container`, `text`, `number`, `boolean`, `object`, `control`,
`any`) derived from the schemas that already exist. Comparing two arbitrary JSON Schemas for
compatibility is neither cheap nor decidable, and the canvas has to answer while the pointer is
moving. One property name rule survives: a property called `containerId`, `parentId` or similar is a
`container` port however the schema types it, because every container id in the product is a string
and typing by schema alone would let a mail's subject be wired into a `parentId`.

**`transform` has a small expression language** rather than a node per operation. "Summarise the mail
and file it under the day it arrived" needs a date formatted, a title joined and an emptiness tested;
none is worth an operation or a node kind. It is a hand-written parser and tree-walking evaluator with
no host access — a workflow is stored in a shared container, so an expression is a string one person
writes and another person's account executes. The picker offers presets that drop in filled-in
expressions, so the common cases are a click.

Two items from "what the platform must grow first" were finished here rather than before: **structured
output** (item 4) and **triggers, delivered** (item 5) — `manifest.triggers` now carries a
`payloadSchema`, which is what a trigger node's output ports are derived from, and `mail.received` and
`rocketchat.message` are fired by their mirrors through `POST /api/plugin/triggers`.

Item 7, the **per-node budget**, is the pull budget spent across a whole run rather than a per-node
allowance; it is a column on the run so that a run parking on a person and resuming an hour later does
not get a fresh one.

## The editor, a week later (2026-08-20)

Eight things, from the first serious sitting at the canvas. Two of them changed a contract and the
rest are the editor learning to behave like the rest of the shell.

**A run can pretend an event happened.** `POST /api/workflows/:id/runs` now takes a `nodeId` as well
as a `payload`, and it must name a **trigger** node. This closes the hole the Run button had from the
start: a graph whose only door is `mail.received` entered at that door with an empty payload, read
nothing, skipped every step after it and reported that it had finished — so the only way to develop
such a graph was to send yourself a mail and wait. The canvas asks first, and the form is the
trigger's own output ports, so a plugin that adds a trigger gets the dialog with no client change.
The run is recorded under the trigger it entered by, labelled `(simulated)`: a test today must not
read as a delivery next month. Nothing is delivered to any subscription and the trigger's filters are
not applied — this is the graph walked with values somebody chose, not a fake event.

**An automatic layout, in `container-model` beside the planner.** A layered draw — longest-path
layering so no wire points backwards, barycentre ordering within a layer, and cards packed against
their measured heights. It is there rather than in the canvas because "nothing overlaps" and "every
wire points right" are claims about numbers, and a canvas is the one place they cannot honestly be
checked; `workflow-layout.test.ts` checks them. It writes every position in one CRDT transaction, so
a second window sees the graph move once rather than watching the boxes walk.

The other six: the side panel's tabs are the shell's `tabs` primitive rather than three hand-rolled
buttons; leaving a tab lets go of what it had selected, because both selections are _drawn on the
canvas_ and there was no way to stop looking at a run at all; the picker's rows are one line with the
explanation on hover, since a list of thirty two-line rows is four screens of explanation to scan for
one word; the reload button moved from the canvas toolbar — where nothing said what it reloaded — into
the run history it belongs to; and the dot grid is `@vue-flow/background` rather than a CSS gradient
on the outer container, which never moved with the graph at all.
