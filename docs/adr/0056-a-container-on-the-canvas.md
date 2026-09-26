# ADR 0056 — A container on the canvas

- **Status:** superseded by [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-20

Adds a tenth kind to ADR 0037's "fixed" list, after ADR 0055's ninth. Builds on ADR 0012 (one drag
flavour) and Note.md §2.3 (containment).

## Context

Every workflow that does anything is about a **place**. File it in that folder, read that page, put
the summary in that document — and until now the way to say which was a modal picker in the
properties panel: select the step, find "Fixed inputs", press a button reading "Choose…", and pick
from a tree drawn over the canvas. Afterwards a box in the panel said the container's title.

Three things were wrong with it, and only the first is a matter of taste.

**It is invisible.** A graph of six boxes that writes into three different folders showed none of
them. To find out where a workflow puts things you selected each step in turn and read a side panel —
which is precisely the sort of thing a canvas exists to stop. The picture claimed to say what the
workflow did and left out the only part anybody worries about.

**It is a second way to answer a question that already had one.** A container input takes a wire. A
container input also took a typed value, and the runner preferred the wire (`resolveInputs`) while the
panel hid the box once a wire arrived — so the same fact was expressed two ways depending on where it
came from, and the planner had to keep asking which (`configuredInstead`). ADR 0054 had already had to
patch the seam between them: drawing a wire now clears the fixed value, because otherwise pulling the
wire off again brought the old one back from nowhere.

**It leaves the canvas unable to check anything.** The tree has rules about what may live inside what
(§2.3) and the server enforces them on every create and every move. A workflow could only ever
discover them by failing: the run reached the step, `assertCreatableIn` refused it, and somebody read
"A Calendar event cannot be put inside a Document" in a run history the next morning. The rule was
knowable; the graph did not hold enough to ask it.

That third one is the reason these two changes are one decision. A dropped container is not merely a
prettier picker — it is a **type**, on the canvas, at authoring time.

## Options

**Draw the picked container on the node.** Cheapest: keep the picker, print the title on the card. It
fixes the invisibility and neither of the others: still two answers to one question, and still a
`parentId` whose type nobody knows until the graph runs.

**A `read` node with a fixed container.** There is already a node that takes a container and passes it
through. But something has to give _it_ the container, and with the picker gone that is circular; and
a `read` projects the whole text of what it names, which is a great deal of work to do in order to
say the word "Projects".

**A tenth node kind that names a container.** More machinery — a kind in the protocol, a shape, a
branch in the runner, a drop handler on the canvas — and it is the only option where the container is
a _thing in the picture_, with a position, a wire, a type, and a place in the undo history.

## Decision

**A container is dropped onto the canvas and becomes a node. It is the only way to give a step a
container, and its type is what makes a placement checkable before anything runs.**

### The node

`kind: "container"`, configured with the id, the title as it was when it was dropped, and the type.
Two outputs — `container` and `title` — and **no `after` and no `done`**: it is a value, not a step,
so there is nothing it could wait for and no moment at which it finishes. A trigger already deviates
from the two-port rule in the same direction.

There is **no picker row for it**. The gesture is the configuration: you get one by dragging a
container in, and you point it somewhere else by dragging a different one. A "Container" row in the
picker would produce a node with nothing in it, which is the thing this decision removes.

It carries `read` risk and it really does read: running it fetches the container, so the title on the
wire is the one it has _now_, and a reference to something that has been deleted fails **on the box
that names it** rather than three steps later as an operation complaining about an id nobody
recognises.

Dropping a **link** names the container it points at. A link's title, icon and content are the
target's; a node naming the link would have an empty title and a type of `link`, which is not what the
gesture meant.

The pane had to be told to let go of its middle. A container dropped anywhere in a pane opens it in a
tab, and only a view that declares `acceptsEmbeds` gets the drop instead — the same flag a document
uses, whose real question is _does the view underneath want its own body?_ Without it the drop never
reached the canvas at all, and a folder dragged onto a workflow opened a folder.

### The picker is gone

A container input is answered by a wire or by nothing. The panel lists the container ports and says
which one is wired, or says to drag one in. Existing graphs still run — the runner has always read
`config.bindings` and still does — but a value nobody can see is worse than one nobody can edit, so a
step holding one says so and offers **"Put it on the canvas"**, which makes the node, draws the wire,
and clears the binding in one transaction and one undo step.

A **trigger's** container filter stays a picker, and the distinction is not a compromise. A trigger has
no inputs, because a run has not started when it is evaluated: its container is part of a
_subscription_, decided by the server before any graph runs, and there is no wire that could reach it.

### The check

`plan()` gains the containment rule, and the catalogue ships what it needs: every container type on
the instance — **not only the offered ones**, because a container node may name a mirrored message or
a section of a page — with `creatableIn`, `contains` and `offered`.

Two placements are checkable, and both need a container node to be checkable at all:

- a `create_container` step whose type is chosen and whose `parentId` comes from a container node;
- a `move_container` step whose `containerId` and `targetId` both come from container nodes.

Wire a trigger's output into `parentId` instead and neither end is knowable, so the check quietly does
not apply. "In some cases", which is the honest description, is also the useful one: the cases it
covers are the ones somebody draws by hand.

The problems are **non-fatal**, like every other per-node problem: the step will fail when it is
reached, and the arms of a branch that never fires must not stop the arm that does.

**No listing is not an empty listing.** The canvas plans on every keystroke, including in the moment
before the catalogue lands, and a planner that read "I have not been told any types" as "there is no
such type" would underline every create step in red on load. The check is skipped entirely until the
list arrives.

### One rule, three askers

The containment rule now lives in `container-model/containment.ts` and the registry, the shell and the
planner all call it. It had been written out twice and was about to be written a third time — and the
third copy is the one that decides what a canvas draws in red, so a disagreement between it and the
server would be an editor lying about what the server will accept.

## Consequences

**Easy.** Where a workflow writes is legible from the picture. A container is a thing with a position,
so it can be moved, laid out by ELK, wired to two steps at once, and taken back with Ctrl-Z. A
placement that cannot work is red before the workflow has ever been turned on.

**Hard.** Naming a container that is not in the sidebar means finding it in the sidebar first — there
is no search-and-pick on the canvas. That is the cost of having one gesture rather than two, and the
tree is where containers are found everywhere else in the product.

The check is **partial by construction**, and a partial check invites being read as a complete one. It
says nothing about a parent that arrives down a wire, and it cannot say anything about permissions,
existence, or a folder deleted between authoring and running. What it catches is the class of mistake
somebody makes while drawing, which is the class worth catching early.

`config.bindings` still answers a container port for a graph written before this. That is deliberate
compatibility rather than a second way of doing it: nothing writes one any more, and the panel's
migration button is how the last of them leave.

**Reversing it** means dropping the kind. `readGraph` skips a node whose kind a build does not know, so
an older build opens such a graph, shows the rest, and reports the input as unwired — which is the
same thing it does for anything else it does not recognise.
