# ADR 0180 — A graph is written blind in three places

- **Status:** superseded by [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16

Builds on ADR 0037 (the typed workflow graph), ADR 0036 (a container's text is its plugin's answer),
ADR 0057 (the assistant writes a workflow) and ADR 0093 (a skill is _how_). Note.md §8.2 for the
graph, §7.7 for the chat mirror.

## Context

Asked to improve a workflow it had written itself — "when it is a chat with one person, `X in Y` is
useless; drop the room from the notification" — the assistant answered that the change was possible
and listed five reasons it could not do it safely. Three of them were true, and each is a fact about
this platform rather than about that model:

1. **It could not tell a one-to-one from a room.** `trigger:rocketchat.message` fires with `channel`,
   `from`, `text` and `sentAt`. The mirror knows perfectly well — a room's `kind` is `d`, and it
   writes exactly that into the room container's config — and none of it is on the payload, so the
   only handle a graph had was the **name of the folder** the message sits under: `operate:container_info`,
   then look for "Direct messages" in the path. That is a folder a person may rename, and the sections
   are created once and never re-titled, so the rename sticks and the branch silently misclassifies
   every message afterwards.
2. **It could not read the language it had to write in.** A `branch` takes a `condition` and a
   `transform` takes an `expression`, and the reference for that language — `functionDocs`, generated
   from the evaluator's own table — is drawn in the properties panel on the canvas and nowhere a
   caller without a browser can reach. What the catalogue carries is two worked examples,
   `value == "now"` on the branch row and `concat(a, " ", b)` on a preset. So `contains`, `if`,
   `coalesce` and thirty-eight others were unknowable, and the assistant said so: it offered to guess
   at the syntax and let `write_workflow` tell it afterwards what was wrong.
3. **It could not read the graph it was about to replace.** `write_workflow` has said "read the
   workflow first if you are changing one" since the day it was written, and nothing could: a
   workflow's text projection is its steps as prose (ADR 0036) — a label, the one line somebody wrote
   in it, and the wires collapsed into "after X and Y". It has no ports in it, no `config.bindings`,
   and no trigger filters. A caller that followed the instruction still rebuilt the graph from a
   paraphrase, and the constants it could not see — the folder a step files into, the icon and colour
   on a notify, the room the trigger is filtered to — were written back as nothing.

The other two reasons the assistant gave were correct and are not defects: rewriting a workflow
switches it off (ADR 0057, deliberate), and it had not verified what `from` and `channel` actually
contain.

That last one is worth recording, because the guess was wrong in an instructive way. In a direct
message the room is named `subscription.fname` — the other person's **display name** — while `from`
is `u.username`, their **handle**. They are not the same string, as the assistant supposed; they are
two renderings of one person, which is why the notification reads `ben in Ben Falk` and why dropping
the wrong half would have kept the handle and thrown away the name.

## Decision

Three holes, three plugs, each in the place that already answers that kind of question.

### The trigger says whether it is a one-to-one

`rocketchat.message` gains `direct` (boolean) and `fromName`; `rocketchat.reaction` gains `direct` and
`authorName`. The mirror has all four to hand where it announces.

**A boolean rather than the room kind.** What a graph asks is "is there one other person here".
RocketChat's `c` and `p` are a distinction about who may join, which is the rail's business; a branch
that had to know the letters would be a branch written against somebody else's vocabulary. `direct`
wires straight into a `branch`, whose condition is then `value`.

**Both names, because neither can be derived from the other.** A workflow that wants one name for
certain writes `coalesce(fromName, from)`; one building a sentence for a person writes `fromName`.
There is no display name for the _reactor_ on a reaction: a reaction arrives as a list of handles, and
learning the name behind one would be a request upstream per reaction, for ever.

This is a payload gaining properties, so it is a trigger node gaining output ports. Nothing existing
changes: `payloadMatches` filters on the keys in a subscription's **config**, and a graph that never
wires the new ports is the graph it was.

### `list_workflow_steps` prints the expression language

With the steps that are written in it — a `branch` or a `transform` in the answer brings the whole
language with it: the scope rule, the operators, and every function there is, **generated from
`functionDocs`**, which is generated from the table the evaluator uses.

Generated, because this file's other listing already settles that argument: a reference typed out in
prose is a second copy that disagrees with the first the day somebody adds a function. On
`list_workflow_steps` rather than in an operation of its own, because it is not a thing to go looking
for — you meet the language when you find the step that needs it. And not in the skill, for the reason
ADR 0093 gives for keeping references out of skill bodies: a skill is the order to do things in and
the mistake that looks right, and the reference is whatever is installed today.

### `read_workflow` — 🟢 read

The graph, **in the shape `write_workflow` takes**: every step with its `step` id, its own id, its
label, its `config` with the bindings in it, and its `x` and `y`; every wire as `from`/`fromPort`/
`to`/`toPort`. Changing one step is now read, edit, write.

**In the write's shape and not in a shape of its own**, so that the round trip is the obvious thing to
do rather than a translation the caller has to get right. The identity keys — `operation`, `trigger`,
`preset` — are left out, because `step` already says them; it is the same line `list_workflow_steps`
draws with its `set:` field. Coordinates come back so that a rewrite leaves the picture where the user
arranged it, rather than re-laying it out under them.

It does **not** replace the text projection, and the two are not alternatives. The projection is for
the index, the exporter and a reader asking what a workflow does (ADR 0036); this is for a caller
holding the graph. `read_container` on a workflow answers exactly as before.

## Consequences

- The skill says "changing one that exists is `read_workflow` first, every time", and says what prose
  loses. The operation's own description says the same thing from the other side, because a model that
  reaches for `write_workflow` without having read the skill still reads that.
- A wire somebody bent by hand on the canvas has waypoints, and `write_workflow` has never taken any:
  a rewrite straightens it. That was true before this and is now easy to notice, since everything else
  survives the round trip. If it matters, waypoints belong in `WorkflowEdgeSpec`.
- The order steps come back in is the document's, which is neither the order they were written in nor
  the order they run. Nothing depends on it; a caller that wants the run order has `plan()`'s, which
  is not exposed here.
- `read_workflow` is offered in the workflow picker like every other operation — a workflow step that
  reads a workflow, next to the one that writes one (ADR 0057 took the same view of `write_workflow`).
- The pipeline that prompted this is not rewritten here. What it needs is now available: a `branch` on
  `direct`, or a single `transform` reading
  `if(direct, channel, concat(fromName, " in ", channel))` into the notify step's title.
