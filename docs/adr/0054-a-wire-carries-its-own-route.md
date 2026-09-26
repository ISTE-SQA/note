# ADR 0054 — A wire carries its own route

- **Status:** superseded by [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-20

Extends ADR 0037 (a workflow is a typed graph over the same operations the agent has). Changes the
`workflow@1` document: `edges` gain an optional `waypoints`.

## Context

ADR 0037's canvas draws every wire as a bezier between two handles, and the layout that tidies the
boxes is `layoutGraph` in `container-model`. Its own header is candid about the ceiling it was built
to:

> It is **not** a graph-drawing library. No dummy nodes for edges that span several layers, no
> iteration to a fixed point, no edge routing.

Those three absences are invisible on the four-box graph the feature was built against and become the
whole experience on a real one:

- an edge from the first column to the fifth is drawn **through** whatever the second, third and
  fourth contain, because nothing reserved a lane for it;
- one barycentre pass leaves crossings that a second and third would have removed;
- a wire that a person wants to route around an obstruction has nowhere to put that intent.

The third is the one that forces a decision rather than a better algorithm. A layout is a **suggestion
about a graph at a moment**: the instant somebody drags a box, whatever the layout computed is about a
graph that no longer exists. So an automatic router alone cannot be the answer, and neither can a
manual one — a canvas people have to hand-route from scratch is worse than a canvas that guesses.

## Options

**Route at render time, store nothing.** An orthogonal router in the edge component, run against the
current node boxes on every frame. Nothing to persist and nothing to migrate. It cannot represent a
person's intent at all — every wire is routed the one way the router likes, and "no, go under" is not
sayable. It also has to re-run on every drag frame, for every edge.

**Store the route on the edge.** One optional array of points in the document. The automatic layout
writes them, a pointer edits them, and a wire nobody has touched has none and is drawn exactly as it
always was. Costs a protocol field and the CRDT read/write around it.

**Store a routing _hint_ instead** (`avoid: nodeId[]`, or a per-edge style). Smaller and more
declarative, and it does not answer the question either: the reason somebody bends a wire is usually
about the picture rather than about a node, and a hint language rich enough to say what a point says
is a worse way to say it.

**ELK for the layout, in `container-model` beside `layoutGraph`.** Rejected on placement rather than
on merit. `container-model` is imported by the server and is deliberately pure, synchronous and
dependency-free; ELK is 1.6MB and asynchronous. A seed script that needs coordinates must go on being
able to get them without loading a graph-drawing library.

## Decision

**A wire carries its own route, and the automatic layout is one of the things that writes it.**

`workflowEdgeSchema` gains `waypoints?: {x, y}[]`, capped at 24, in the same coordinate space as a
node's `x`/`y`. Absent means "draw it however you like", which is what every existing edge is and what
every short hop between neighbouring columns stays.

**ELK lives in the workflow plugin, loaded on demand.** `packages/plugins/workflow/src/layout.ts`
dynamically imports `elkjs`, so it is a chunk fetched the first time somebody presses _Tidy_ and never
on the path that merely opens a workflow. It is asked about the boxes vue-flow has **measured** — node
sizes and handle offsets, declared to ELK as `FIXED_POS` ports — rather than about constants copied
out of the card component, so a route ends on the dot a wire actually attaches to.

`layoutGraph` stays where it is, keeps its tests, and becomes two things: what a non-browser caller
uses, and the fallback when the ELK chunk does not load.

## Consequences

**Easy.** A wire can be routed by hand and stays routed, because a waypoint is in the document like a
node's position. The two sources of a route are the same field, so tidying and dragging compose
instead of fighting: ELK's bend points arrive as ordinary waypoints, and the first thing somebody does
is drag one. A second window sees a route change like any other mutation.

**Hard.** Waypoints are in canvas coordinates and are therefore **stale after the boxes move** — drag
a node far enough and its wire's bends are somewhere irrelevant. That is the honest cost of storing
intent rather than deriving it, and it is why _Tidy_ rewrites every route it computes and the fallback
clears them. Nothing yet re-fits a hand-made route to a moved box; the escape is to drag the bend, or
to tidy.

**Reversing it** means dropping the field: the schema makes it optional, `readGraph` drops what it
cannot parse, and the edge component falls back to a bezier when there are no waypoints — so a build
without this renders a routed graph as the curves it drew before, losing the routes and nothing else.
