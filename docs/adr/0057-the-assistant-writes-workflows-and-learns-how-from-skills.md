# 0057 — The assistant reads and writes workflows but never turns one on, and learns how from skills its owners write

- **Status:** accepted
- **Date:** 2026-08-21
- **Revised:** 2026-09-16
- **Absorbs:** 0093, 0180
- **Related:** [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md), [0159](0159-the-agent-edits-a-document-as-markdown-in-place.md)

## Context

Asked to build a workflow, the assistant designed a correct five-step graph in prose and then could
do nothing with it (measured against `qwen-38-27B`, 2026-08-21): `create_container` dropped the graph
it put in `fields.content`, `edit_container` said "A workflow has no editable field called content.
It accepts: nothing.", and it gave up, leaving a container whose projection read `An empty workflow.`
A graph is a CRDT the platform owns (`workflow@1`); no set of scalar fields in an `agentSchema` can
express one, and the catalogue of steps depends on what is installed.

Once there was a door, the knowledge became the gap: "the agent had considerable issues with e.g.
creating a workflow, as it first needed to look at examples". The system prompt carried a fixed
workflow recipe and a "Remembering" paragraph sent to every conversation, and everything else had been
patched into one operation's description a sentence at a time — while the plugins' own manifests held
pages of doc comments on exactly what a model gets wrong.

Asked later to improve a workflow it had written, the assistant listed three true reasons it could
not: it could not tell a one-to-one chat from a room, it could not read the expression language it had
to write, and it could not read the graph it was about to replace.

## Options

- **An `agentSchema` for `workflow` with the graph as a JSON field.** A lie about what `edit_container`
  does, and no way to learn what a step is called.
- **A markdown syntax for graphs, parsed on the way in.** A second serialisation that drifts from the
  one the canvas writes.
- **Drive the editor.** There is none on the server, and a turn may run with nobody looking.
- **Skills behind the asset proxy.** `plugins/assets.ts` is hardened against serving markup from this
  origin, and a turn should never fetch while in flight.
- **A `list_skills` operation.** A round spent fetching what the model could have been handed.

## Decision

### 1. Three workflow operations, and none that switches one on

- **`list_workflow_steps` — 🟢 read.** The node catalogue as a wire needs it: every step's id, label,
  group and ports with required ones starred and each port's type, plus a `set:` line of the fields a
  step takes that are not its identity (without it, nothing says `analyze` has a `schema`, the field
  that decides its output ports). `q` searches. When a `branch` or `transform` is in the answer, the
  **expression language comes with it** — scope rule, operators and every function — generated from
  `functionDocs`, which is generated from the evaluator's table.
- **`read_workflow` — 🟢 read.** The graph **in `write_workflow`'s input shape**: every step with its
  `step` id, own id, label, `config` including bindings, and `x`/`y`; every wire as
  `from`/`fromPort`/`to`/`toPort`. Identity keys (`operation`, `trigger`, `preset`) are left out
  because `step` says them. Changing a workflow is read, edit, write. The text projection is unchanged
  and is for the index and readers ([0036](0036-a-containers-text-is-its-plugins-answer.md)).
- **`write_workflow` — 🔵 write** (`server/src/workflows/authoring.ts`). Takes steps and wires and
  **replaces the graph**; merging would need a rule for the step nobody mentioned.
  - **A step names a template id** from the catalogue (`operate:create_container`), which carries the
    kind and base config; the caller's `config` is merged over it, as the picker does on a drop. A
    constant for an input port goes in `config.bindings`, keyed by port name.
  - **It lays the graph out** with `layoutGraph` when any coordinates are missing.
  - **It refuses only what it cannot represent**: an unknown step id (with the nearest names) and a
    wire to a step not in the graph. Everything else is written and the result carries `plan()`'s
    problems, in the canvas's words. The feedback loop is the feature: told `= means nothing here`,
    the model's next call used `==`.
  - **`enabled` is not an argument, and writing a graph switches the workflow off** — not "unless it
    was already on". The person accepted the graph that was there, not this one.

The guard is not about what a step may do — a run acts as a person, out of the same registry, and
`never` is not in the catalogue ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)). It is that **turning a workflow on is standing
authority**: it runs again and again, unattended, and `confirm` steps run without asking once it is on
([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)). The graph is the assistant's to propose and the person's to accept, by the switch
on the canvas where the picture is. The system prompt says so too, because a model that knows it
cannot start a workflow points at the switch.

The three operations are offered in the workflow picker as well, like every operation.

### 2. `plan()` catches graphs that parse and never fire

In `plan()`, so the canvas underlines them too; all non-fatal.

- **A name the step has not got.** A `branch` or `transform` sees exactly its inputs; `urgent` is
  always `null`, so the branch never fires.
- **A condition that reads nothing.** Told `urgent` was not a name, the model quoted it — a constant,
  always true. The message names the shape of the answer: _compare one of those against text — for
  instance `value == "urgent"`_.
- **A property of something that is not an object**, which needs the wires.

### 3. A skill is _how_, and whoever owns the thing writes it

- **A skill is a declaration**: `skills[]` on a plugin manifest (`pluginSkillSchema`): an `id`, a
  `name`, a one-line `description` of when to use it, a markdown `body` of at most 8 KB, and an
  optional `when`. The platform's own are in `agent/skills/platform.ts` (`build-a-workflow`,
  `keep-something-for-later`); calendar, mail, mediawiki and table ship theirs. The body lives in the
  manifest, validated and stored at install, versioned with its plugin.
- **Two levels.** The system message carries one line per skill (`skillsBlock`, at most `maxIndexed`
  = 40, and a truncated index **says so**). **`read_skill`** — 🟢 read — returns the body, fenced and
  attributed to its plugin. The `agent` workflow step's prompt gets the index too.
- **`when.containerTypes` and `when.operations` order and mark a line; they never load a body.**
- **A skill teaches and never permits.** Nothing in a body reaches the gate. A body must not restate a
  class, a permission or a limit — those have one home each — and `manifests.test.ts` enforces it. A
  body is never assembled from anything a user wrote.
- **`Operation.platformOnly`** lets `read_skill` and `list_workflow_steps` into a confined `agent`
  step, which otherwise drops operations with no container argument. They answer about the instance,
  not anybody's things, and the confined step is the one with nobody to ask.
- **A skill is checked, because it fails silently.** `manifests.test.ts` checks that every `trigger:`
  a body names is declared and every worked example is valid JSON; `workflows.integration.test.ts`
  runs the platform examples through `readSpec` and `build` — what `write_workflow` calls — and
  requires a plan with no problems.

### 4. The trigger says whether it is a one-to-one

`rocketchat.message` carries `direct` and `fromName`; `rocketchat.reaction` carries `direct` and
`authorName`. **A boolean, not RocketChat's room kind** — a graph asks "is there one other person
here", not who may join. **Both names**, because in a direct message the room is named with the other
person's display name while `from` is their handle, and neither derives from the other
(`coalesce(fromName, from)` gets one for certain). A reactor has no display name: a reaction arrives
as handles, and learning a name would be a request upstream per reaction.

## Consequences

- Rewriting a live workflow switches it off. "Fix the prompt in my workflow" ends with it off, and
  the operation's result says so, so the answer does.
- `create_container` no longer reports `title` as ignored when it used it; that false report once made
  a model create the container twice.
- `OperationDeps.workflows` needs the catalogue, which is assembled from the operations, so the
  dependency is two thunks evaluated per request.
- Every conversation pays for the skills index, one line per skill; the bodies cost a round only when
  read. At the time skills shipped, moving the two recipes out of the fixed prompt made the system
  message about 34 tokens longer in exchange for ~15 KB of instructions reachable in one call.
- **`write_workflow` takes no waypoints**, so a rewrite straightens a wire bent by hand. If that
  matters, waypoints belong in `WorkflowEdgeSpec`.
- `read_workflow` returns steps in document order, which is neither authoring nor run order.
- **Not built:** a skill a person writes (different trust, versioning and failure modes; to be argued
  on its own), and an admin override of a plugin's skill.

## History

- 2026-08-21 — `list_workflow_steps` and `write_workflow`; writing a graph switches it off; three new
  `plan()` checks.
- 2026-08-29 — Skills: the workflow recipe and "Remembering" left the fixed prompt; `read_skill`,
  `platformOnly`; the check found `write_workflow` wrongly describing constants as `config` rather
  than `config.bindings` (was ADR 0093).
- 2026-09-16 — `read_workflow`; the expression language in the step listing; `direct` and display
  names on RocketChat triggers (was ADR 0180).
