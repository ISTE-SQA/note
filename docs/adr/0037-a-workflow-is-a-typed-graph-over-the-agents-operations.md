# 0037 — A workflow is a typed graph over the same operations the agent has

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-08-20
- **Absorbs:** 0054, 0055, 0056
- **Related:** [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0052](0052-a-platform-type-can-have-a-plugins-face.md), [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)

## Context

`Note.md` §8.2 asks for workflows: authored on a canvas, a workflow _is_ a container, plugin-declared
triggers feed condition and transform steps which feed actions, executed server-side on the job queue
with an observable run history.

A workflow is wanted **not** as a second, weaker agent but as what makes an agent predictable:
"summarise an incoming mail" is a good task for a model and a bad thing to leave to one, because its
value is that it happens the same way every time. The graph is where a person controls the steps and
**what may happen at each one**, and it carries **data**, not only control: a model step fills a
declared shape that later steps branch on or write somewhere, rather than a paragraph the next step
has to parse.

## Options

- **Its own action library**, a node type per thing a workflow can do. It forks: the agent's
  `create_container` and the workflow's drift, they classify risk differently, and every plugin
  capability has to be adopted twice.
- **Every node a small agent turn.** Gives up the point: a graph of prompts is no more predictable than
  one prompt.
- **A shared mutable bag** instead of wires. Untypeable; every graph becomes conventions about key
  names only its author remembers.
- **Everything is a container** on the wire. Far too coarse: "was this an invoice, and for how much" is
  two fields.
- **Confine an agent step by its prompt.** A request, honoured by a cooperative model and ignored by a
  confused one.
- **ELK in `container-model`.** It is 1.6 MB and asynchronous; `container-model` is imported by the
  server and stays pure, synchronous and dependency-free.

## Decision

### 1. One operation registry, three callers

The unit is an **operation**: a name, an argument JSON Schema, a result JSON Schema, a risk class
([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)) and a run function. Platform operations, plugin capabilities and plugin container
actions are all operations. The **agent** turns them into tool specs, a **workflow node** binds their
arguments to input ports, and the **shell** calls capabilities and actions from menus. "The agent may
never send a mail" has one implementation.

### 2. A workflow is a container, drawn by a plugin and run by the platform

`workflow` is a platform container type whose content is `workflow@1`
(`container-model/workflow-*.ts`). The canvas is the workflow plugin's (`renders: ["workflow"]`,
[0052](0052-a-platform-type-can-have-a-plugins-face.md)); the runner and trigger subscriptions are the platform's
(`server/src/workflows/`), because a run calls the registry with a person's authority, which no plugin
may be handed. A run is a BullMQ job; one that parks on a person survives a restart the same way a
chat turn does ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)).

**Who a run acts as** ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)): a run started by hand acts as the person who pressed Run; a
triggered run acts as the owner, because nobody pressed anything.

### 3. Ten node kinds, fixed

`trigger`, `container`, `read`, `analyze`, `agent`, `operate`, `branch`, `transform`, `ask`, `notify`
(`workflowNodeKinds`, `packages/protocol/src/workflows.ts`). Fixed on purpose: a plugin extends
workflows by publishing a capability, which `operate` reaches through the registry. A plugin that could
add a kind could add a way to do something the registry has never classified. `readGraph` skips a node
whose kind a build does not know, so an older build opens a newer graph and shows the rest.

- **`trigger`** — a plugin-declared trigger; its outputs are derived from the manifest's
  `payloadSchema`. Mirrors fire triggers through `POST /api/plugin/triggers`.
- **`read`** — a container's text projection ([0036](0036-a-containers-text-is-its-plugins-answer.md)), config and children.
- **`analyze`** — a model call with **no tools**, a system prompt, and an **output schema the author
  writes**, sent as `responseFormat`. It reads, decides and fills a shape; acting is wired downstream.
- **`operate`** — exactly one registry operation, arguments bound from ports.
- **`branch`** and **`ask`** carry the value they were given through `then`/`else`: exactly one arm
  fires, and everything downstream of the other is skipped. Find-or-create needs both arms to deliver
  a container id to the same input.
- **`transform`** — a small expression language, a hand-written parser and tree-walking evaluator
  with no host access (`container-model/workflow-expressions.ts`). A workflow lives in a shared
  container, so an expression is a string one person writes and another person's account runs.
- **`notify`** — a notification; gives nothing.
- **`agent`** and **`container`** — §5 and §6.

### 4. Ports are named shapes

Seven: `container`, `text`, `number`, `boolean`, `object`, `control`, `any`. Comparing arbitrary JSON
Schemas is neither cheap nor decidable, and the canvas answers while the pointer moves. A control
**input** accepts any output (did this happen?); a control **output** feeds only control inputs. There
is no widening ladder — conversions are `transform`'s job. A property named in `containerNames`
(`containerId`, `parentId`, …) is a `container` port whatever its schema says, so a mail's subject
cannot be wired into a `parentId`.

### 5. Authority is readable off the graph

Every `operate` node names one operation, so a workflow's authority is on the canvas, and the class is
drawn on the box in words. `never` operations are not in the picker and are refused at call time.
`read`, `write` and `confirm` run once the workflow is switched on; only an `ask` node stops on a
person ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)).

### 6. An agent step declares its bound

A task nobody can draw — "file this under the right project" — is one `agent` node whose
configuration is its authority:

|                         |                                                         |
| ----------------------- | ------------------------------------------------------- |
| **`authority: read`**   | only `read` operations are offered                      |
| **`authority: write`**  | `read` and `write`                                      |
| **`reach: everything`** | anywhere the run's principal can reach                  |
| **`reach: container`**  | one container and its subtree, given on a required port |

The node's risk word is derived from `authority`, so the card says "reads only" or "changes things"
before it has run. **`confirm` is refused, never parked.** **Confinement is enforced, never prompted**
(`workflows/scope.ts`): the tool list is cut before the model sees it, and every call is checked
before it runs. An operation with no container-valued argument is not offered to a confined step,
unless it is `platformOnly` ([0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)). **Every container argument an operation declares must
be supplied, and inside** — absence is a refusal. `search_containers` takes an optional container
filter, and the first confined step that ran omitted it and searched everything.

The loop is the runner's own: four rounds (`agentRounds`), the last with no tools, sharing with the
chat only the registry, `riskOf` and `OperationContext`. Its failures and retries are
[0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md).

### 7. A container is given to a step by dropping it on the canvas

A container dropped on the canvas becomes a `container` node holding its id, title and type. Two
outputs, `container` and `title`, and no `after` or `done`: it is a value, not a step. There is no
picker row for it; the gesture is the configuration. It carries `read` risk and really reads, so a
deleted target fails on the box that names it. Dropping a **link** names its target. The pane passes
the drop to the canvas because the view declares `acceptsEmbeds`. Only the full editor takes one: what
a canvas embedded in a page keeps and drops is [0083](0083-an-embed-is-the-thing-itself.md)'s rule.

**A container input is answered by a wire or by nothing.** Graphs holding a value in
`config.bindings` for a container port still run, and the panel offers **"Put it on the canvas"**,
which makes the node, draws the wire and clears the binding in one undo step. A **trigger's**
container filter stays a picker: it belongs to a subscription, decided before any graph runs.

**`plan()` checks containment** for a `create_container` whose `parentId` comes from a container node
and a `move_container` whose both ends do, against a catalogue of every type on the instance (not only
the offered ones). The problems are non-fatal, and the check is **skipped until the catalogue arrives**
— no listing is not an empty listing. The rule lives once, in `container-model/containment.ts`, called
by the registry, the shell and the planner.

### 8. A wire carries its own route

`workflowEdgeSchema` has optional `waypoints: {x, y}[]`, at most 24, in canvas coordinates; absent
means a bezier. **Tidy** runs ELK from the workflow plugin (`plugins/workflow/src/lib/layout.ts`),
loaded on demand, against the node sizes and handle offsets vue-flow **measured**, and writes its bend
points as ordinary waypoints; a person drags them. `layoutGraph` in `container-model` — longest-path
layering, barycentre ordering, cards packed by height, tested for no overlaps and no backward wires —
is what non-browser callers use and the fallback when the ELK chunk does not load. A layout writes
every position in one CRDT transaction.

### 9. Runs are observable, and can be simulated

A run records inputs, per-node outcomes including skipped nodes, operation calls and errors — not
`analyze`'s reasoning, which is transcript, not record. It carries its own `created` set and pull
budget (`pullsSpent`), columns so that a park an hour long does not reset them.

**A run can pretend an event happened.** `POST /api/workflows/:id/runs` takes a `nodeId` naming a
**trigger** and a payload the canvas asks for, using the trigger's own output ports as the form. The
run is labelled `(simulated)`; nothing is delivered to a subscription and filters are not applied.

### Who a triggered run acts as, and what it may reach

A triggered run acts as the person who switched the workflow on, a copy arrives switched off, and a
run's outputs are its own user's — [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md) §4 holds the rule (security review 2026-12-14, H5, M12). An
`operate` node refuses any operation that reaches outside the platform (`Operation.reachesOut`: plugin
capabilities and actions, upstream search and mirror) when it resolves to `confirm`, because nobody is
there to be asked; platform `confirm` operations such as `delete_container` still run as before (M15). That
also refuses imports, fetch-everything actions, invitations and any pull past the budget inside a
workflow.

## Consequences

- The agent and workflows are one mechanism with two front ends. The cost was paid up front by the
  agent: every tool had to become a declared operation with a result schema.
- **What an agent step will do is not readable off the graph — only its bound.** That is a real
  weakening of §5 and why the bound is drawn on the card. A confined step is also meaningfully less
  capable: it loses what cannot be pointed at a container (the memory) and must be told the container
  even for arguments the operation treats as optional.
- Where a workflow writes is legible from the picture, and a placement that cannot work is red before
  the workflow is ever turned on. The check is **partial by construction**: it says nothing about a
  parent that arrives down a wire, permissions, or a folder deleted between authoring and running.
- Naming a container not in the sidebar means finding it there first; there is no search-and-pick on
  the canvas.
- **Waypoints go stale when boxes move.** Nothing re-fits a hand-made route; drag the bend or tidy.
  Dropping the field loses the routes and nothing else.

## History

- 2026-08-19 — Proposed: one operation registry, typed ports, eight node kinds; `confirm` operations
  needed an `ask` node or parked.
- 2026-08-20 — Built: `workflow` as a core type drawn by the shell; branch/ask carry values; named port
  shapes; expression language; triggers delivered with `payloadSchema`; simulated runs; auto-layout.
- 2026-08-20 — Wires gained waypoints and Tidy runs ELK in the workflow plugin (was ADR 0054).
- 2026-08-20 — A ninth kind, `agent`, whose configuration is its authority (was ADR 0055).
- 2026-08-20 — A tenth kind, `container`; the fixed-input picker removed; containment checked in
  `plan()` (was ADR 0056).
- 2026-08-20 — The canvas moved into the workflow plugin; the runner stayed (see [0052](0052-a-platform-type-can-have-a-plugins-face.md)).
- 2026-08-29 — `confirm` steps run once the workflow is on; only `ask` parks (see [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)).
- 2026-09-02 — A manual run acts as whoever started it, not the owner (see [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)).
- 2026-12-14 — A run's start and end are announced as an `updated` change of the workflow container, with no write (no `rev` bump). The Runs tab re-reads on it and on `shell.reconnected`, and polls only for a shown run's steps.
- 2026-12-14 — One action, one `container.changed` run: an event marked `incidental` (`reorder`, `restore`, `collateral`) is skipped by the trigger. A move among the same siblings, the move a re-homing restore makes, a page's embed reorder and a trash or restore's collateral fire nothing; a move to another folder still fires `moved`. A tree settle no longer repeats a server write's event (`TreeService.hold`).
- 2026-12-15 — Triggered runs act as their enabler; `operate` refuses outward `confirm` calls (security review 2026-12-14, H5, M15).
