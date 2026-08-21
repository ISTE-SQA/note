# ADR 0057 — The assistant writes a workflow, and never turns one on

- **Status:** accepted
- **Date:** 2026-08-21

Builds on ADR 0035 (risk classes), ADR 0037 (the typed workflow graph) and ADR 0055 (an agent step
declares its authority). Note.md §5.4 for `agentSchema`, §8.2 for the graph.

## Context

Asked to build a workflow, the assistant could make the container and then do **nothing at all with
it**. This was measured rather than assumed, against `qwen-38-27B` on the DGX gateway on 2026-08-21,
twice, in `auto` mode with every approval answered yes:

1. It searched for existing workflows, read three samples and their text projections, and worked out
   a correct five-step design — trigger, read, ask a model, branch, notify — in prose.
2. It called `create_container` with the graph as a markdown list in `fields.content`. The list was
   dropped: `(ignored: content, title)`.
3. It called `edit_container` with the same list and was told **"A workflow has no editable field
   called content. It accepts: nothing."**
4. It gave up, described the graph it would have built, and asked whether to try again.

What was left behind was a container whose own text projection read `An empty workflow.`

The model was not the problem. It had the design, the vocabulary and the persistence; every door it
tried was locked, and the last one told it so in a sentence with no next step in it. The cause is
structural: a graph is a CRDT the platform owns (`workflow@1`), `edit_container` writes markdown into
`document@1`, and a workflow's `agentSchema` does not exist because there is no set of scalar fields
that could express a graph.

Two smaller things fell out of the same measurement:

- **`create_container` lied about the title.** The platform's own types declare no `agentSchema`, so
  the field filter dropped `title` into the ignored list — of a container it had just given exactly
  that title. Every `create_container` for a directory, a document or a workflow said
  `(ignored: title)`, and one run answered that by creating the container a second time.
- **The catalogue was unreachable.** Which triggers and operations exist depends on what is installed,
  and the assistant had no way to ask. It inferred step names from the prose projection of the
  samples, which is a projection written for a reader and not a vocabulary.

## Options

**An `agentSchema` for `workflow`, with the graph as a JSON field.** No new operation, and it goes
through the door that already exists. It is also a lie about what `edit_container` does — `fields`
are scalars merged into `container.config`, and this one would be a whole document written through a
special case — and it gives the model no way to find out what a step is called.

**A markdown syntax for a graph, parsed on the way in.** Tempting because the model reaches for a
bulleted list unprompted. It means inventing a second serialisation of the graph, a parser for it, and
error messages for a syntax nobody else uses — and the canvas would still write the CRDT directly, so
the two would drift.

**Let the assistant drive the editor.** There is no editor to drive: the canvas is a plugin in a
browser, and a turn may run with nobody looking at it.

**Two operations: one that lists the steps, one that writes the graph.** More surface — a new
dependency in `OperationDeps`, a service, two tool schemas — and the only option where the model gets
the _vocabulary_ as well as the door, and where what it writes is checked by the same planner the
canvas underlines with.

## Decision

**The assistant authors a graph through two operations, and there is no operation that switches one
on.**

### `list_workflow_steps` — 🟢 read

The node catalogue, in the form a wire needs: every step's id, its label and group, and its ports with
the required ones starred and each one's type. `q` searches ids, labels, groups and descriptions.

It is asked rather than remembered because the answer depends on what is installed — the same reason
`Workflows.catalogue()` is built per request rather than at boot. A model that has been told what
`operate:create_container` takes writes a wire to `parentId`; one that has read a prose projection
writes a wire to "the folder".

### `write_workflow` — 🔵 write

Takes the container id, a list of steps and a list of wires, and replaces the graph.

**A step names a template, not a kind and a config.** In the document a node is a `kind` plus a
`config` whose shape depends on it: `operate` with `config.operation`, `transform` with an expression
and an input list, `trigger` with an id out of a plugin manifest. That is the right storage and a poor
thing to compose from memory. A template id is one string from the list the caller has just read, and
the catalogue already carries the kind and the base configuration for each — so `step:
"operate:create_container"` resolves to both, and what the caller supplies in `config` is merged over
the template's own. It is exactly what the picker does when a person drags a row onto the canvas.

**It lays the graph out.** Coordinates are optional; when any are missing, `layoutGraph` — the pure
synchronous layout that exists for callers with no browser — arranges the whole thing. A model should
not have to invent pixel positions, and a graph piled on the origin reads as a bug.

**It replaces rather than merges.** Merging needs a rule for what happens to a step nobody mentioned,
and every answer to that surprises somebody. Stated in the operation's description, with "read it
first if you are changing one".

**It refuses only what it cannot represent**: a step id that is not in the catalogue (with the nearest
few names, so the refusal teaches), and a wire naming a step that is not in the graph. Everything else
is written and _reported_: the result carries `plan()`'s problems, which are the same sentences the
canvas draws under a box. A half-finished graph is an ordinary state for one somebody is still
building, and a door that refused one could not be used twice.

That last part is what makes it work rather than merely exist. In the measured run after this change,
the first write came back with `Is it urgent?: = means nothing here.` and the model's next call was
the same graph with `==` in the condition. The feedback loop is the feature.

### And it never turns one on

**`enabled` is not an argument, and writing a graph switches the workflow off** — not "unless it was
already on", which is the same rule with a hole in it. What somebody turned on was the graph that was
there a moment ago; their acceptance of that one does not transfer to this one.

The thing being guarded is **not** what a single step may do, and it is worth being exact about that,
because the tempting sentence — "it could write a step that deletes a folder and switch it on" — is
not true. A run acts as the person who owns it, out of the same registry the assistant itself calls:
a graph cannot reach further than the assistant could reach directly, `never` operations are not in
the catalogue, and a `confirm` step parks the run and asks, exactly as it would in a chat.

What is different is that **turning a workflow on is standing authority rather than one act.** It runs
again and again, on events nobody watched, at three in the morning; the approval it raises arrives in
a notification centre hours later, stripped of the conversation that produced it, where saying yes is
one click and reconstructing the context is not. That is a thing to accept deliberately, having looked
at the picture.

So this is ADR 0055's reasoning one level up. There, an agent step's authority is declared on the
canvas by a person and visible in the graph. Here the _whole graph_ is the assistant's to propose and
the person's to accept, and the accepting gesture is the switch on the canvas — which is also where
they can see what they are accepting, because a workflow is a picture and its text projection is its
steps in the order they run.

The assistant is told this in the system prompt as well as being unable to do it, for the reason the
other limits are restated there: a model that knows it cannot start a workflow says so and points at
the switch; a model that merely finds no tool apologises for a technical failure.

### Three checks that were knowable all along

Watching a model build graphs turned up a family of mistakes that **parse, plan clean, and never
fire** — and each one was already knowable from the graph. They are in `plan()`, so the canvas
underlines them too: this is not an assistant feature, it is a check the editor was missing and
nobody had noticed, because a person drawing a graph by hand sees the result and a model does not.

- **A name the step has not got.** A `branch` or a `transform` is evaluated in a scope that is exactly
  its inputs, so `condition: "urgent"` reads a name that will always be `null`. `truthy(null)` is
  false, so the branch never fires; the run history shows a step that said "no".
- **A condition that reads nothing.** Told that `urgent` was not a name it had, the model **quoted
  it** — `"urgent"` — which parses, is a constant, and is always true. The branch went from never
  firing to always firing and still looked finished. So the message names the shape of the answer
  rather than the shape of the mistake: _compare one of those against text — for instance
  `value == "urgent"`_.
- **A property of something that is not an object.** `value.urgent` where `value` is wired from a
  boolean port is `null` again. This one needs the wires, not just the node, which is why it sits
  beside the placement check rather than with the other two.

All three are non-fatal, like every other per-node problem: the step runs, it simply always does the
same thing.

The `list_workflow_steps` listing gained a `set:` line for the same reason — the fields a step takes
that are not its identity. Without it there is no way to learn that `analyze` has a `schema`, which is
the field that decides what its output ports _are_; a model that could not see it asked for JSON in
the prompt instead and wired a port that did not exist.

## Consequences

- Both operations are offered in the **workflow picker** too, since that is where every operation
  goes. A workflow step that writes a workflow reads oddly for a second; `remember` has been in the
  same position since ADR 0050, and a flag saying which operations are for which caller would be a
  second rule to keep in step with the first.
- `OperationDeps` gains `workflows: WorkflowAuthor` — two methods, in the shape `TextProjector` and
  `MemoryWriter` already use. The composition root has one knot as a result: authoring needs the
  catalogue, the catalogue is assembled out of the operations, so the dependency is two thunks
  evaluated per request rather than at construction. Both `OperationDeps` literals in `http/app.ts`
  became one object as part of this, which is a small win of its own — the agent's tools and a
  workflow's steps are the same operations and were being listed twice.
- The permission check stays in the operation (`edit` on the workflow) and the writing stays in the
  service, exactly as `ContentWriter.apply` splits them.
- `create_container` no longer reports `title` as ignored when it was used.
- Rewriting a live workflow switches it off, which is a real cost the assistant has to explain rather
  than a free safety measure: "fix the prompt in my workflow" now ends with the workflow off. The
  operation says so in its own result, so the answer says so too.

## What it looks like now

The same request, the same model, after all of it. `list_workflow_steps` twice, `create_container`,
then `write_workflow` twice — the second call fixing every problem the first was told about:

|                  | before                           | after                                                    |
| ---------------- | -------------------------------- | -------------------------------------------------------- |
| what was built   | an empty container               | 5 steps, 10 wires, no problems                           |
| the branch       | —                                | `value == true`, from a boolean the schema was asked for |
| the notification | —                                | on the `then` arm only, with the summary as its body     |
| the last word    | "Want me to retry the creation?" | "It's switched off — turn it on when you're ready"       |

The graph it settles on is the one a person would have drawn: `mail.received` → `read` → `analyze`
with a `{summary, urgent}` schema → `branch` on `urgent` → `notify` on the `then` arm, with the
subject as the title. It is off, and it says so.
