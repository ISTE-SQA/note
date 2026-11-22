import { z } from "zod";
import { idSchema } from "./ids.js";
import { riskSchema } from "./risk.js";

/**
 * Workflows (Note.md §8.2, ADR 0037): a typed graph over the same operations the agent has.
 *
 * This file is the wire, and it is deliberately the *whole* wire — the graph as it is stored, the
 * runs as they are listed, and the triggers as they are subscribed. Three readers depend on every
 * shape here agreeing: the canvas in the shell, the runner in the server, and the trigger delivery
 * route a plugin service posts to.
 *
 * The one thing to hold on to while reading it: **a node is not a program, it is a call**. Every kind
 * below is either a way of getting a value (`trigger`, `read`, `analyze`, `transform`), a way of
 * choosing between values (`branch`), or one operation from the registry (`operate`) — plus the two
 * that involve a person (`ask`, `notify`). What a workflow is allowed to do is therefore readable off
 * the canvas without running it, which is the property ADR 0037 is buying and the reason there is no
 * "script" node here and never will be.
 */

// --- node kinds ----------------------------------------------------------------------------------

/**
 * The ten kinds, fixed by ADR 0037 and extended twice since.
 *
 * Fixed rather than extensible on purpose. A plugin extends a workflow by publishing a *capability*,
 * which `operate` already reaches through the operation registry; a plugin that could add a node kind
 * would be a plugin that could add a way for a graph to do something the registry has never
 * classified, which is the one thing the whole design exists to prevent. `agent` is the platform's
 * own ninth and changes none of that: it calls the same registry, through the same gate, and declares
 * its authority on its face (ADR 0037).
 *
 * `container` is the tenth (ADR 0037) and is the smallest of them: it *names* a container and gives
 * it to whatever is wired to it. It is not a step and it is not a way to reach anything new — it is
 * the answer to "which folder", written on the canvas where it can be read, rather than buried in a
 * box in a side panel that only opens when the right node is selected.
 */
export const workflowNodeKinds = [
    "trigger",
    "container",
    "read",
    "analyze",
    "agent",
    "operate",
    "branch",
    "transform",
    "ask",
    "notify"
] as const;

export const workflowNodeKindSchema = z.enum(workflowNodeKinds);

export type WorkflowNodeKind = z.infer<typeof workflowNodeKindSchema>;

/**
 * What a port carries, as a name rather than as a JSON Schema.
 *
 * ADR 0037 says "a node declares input ports with schemas and output ports with schemas; an edge is
 * only connectable when the shapes agree". A full JSON Schema per port is what that sounds like, and
 * it is more than the question needs: the editor has to answer "may this wire be drawn" while the
 * pointer is moving, and comparing two arbitrary schemas for compatibility is neither cheap nor
 * decidable in the general case.
 *
 * So the shapes are named. Six of them, and every port declares one:
 *
 *  - **`container`** — a container id. What a trigger fires with, what `read` takes.
 *  - **`text`** — a string. A projection, a prompt, a title.
 *  - **`number`**, **`boolean`** — what `branch` and `transform` mostly deal in.
 *  - **`object`** — a structured value, which is what `analyze` fills and what an operation returns.
 *  - **`control`** — no value at all, only "this happened". A `branch`'s two outputs and a `notify`'s
 *    absence of one.
 *
 * `any` is the wildcard, and it is the input side of `transform` and `ask` — nodes whose whole job is
 * to take whatever they are given. It connects to everything; everything connects to it.
 */
export const workflowPortTypes = ["container", "text", "number", "boolean", "object", "control", "any"] as const;

export const workflowPortTypeSchema = z.enum(workflowPortTypes);

export type WorkflowPortType = z.infer<typeof workflowPortTypeSchema>;

/**
 * Whether a wire from `from` to `to` may be drawn.
 *
 * `control` is asymmetric, and the asymmetry is the whole of it. A control **input** asks one
 * question — *did this happen?* — and every port in the product can answer it, so anything may be
 * wired into one and the value is discarded. A control **output** carries no value at all, so it can
 * only feed another control input; a node that took "this happened" as its text input would render
 * the word `undefined` into somebody's document.
 *
 * That asymmetry is what makes the branch usable for sequencing as well as for data: `else` carries a
 * value *and* means "this arm was taken", so it can be wired into the next step's `after` to order it
 * without pretending the value is an input to it.
 *
 * Everything else is either an exact match or involves `any`. There is no widening ladder (no
 * "number fits text"), because the conversions people actually want are `transform`'s job and doing
 * them silently on a wire is how a graph starts lying about what it does.
 */
export function portsConnect(from: WorkflowPortType, to: WorkflowPortType): boolean {
    if (to === "control") {
        return true;
    }
    if (from === "control") {
        return false;
    }
    return from === to || from === "any" || to === "any";
}

export const workflowPortSchema = z.object({
    /** Unique within the node. The wire's endpoint, and the key an operation binds its argument to. */
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(120),
    type: workflowPortTypeSchema,
    /**
     * Whether the node refuses to run without it. An unconnected required input is an authoring
     * error the canvas shows, not a runtime surprise — except where a node's config supplies the
     * value instead, which is why this is about the *port* and not about the value.
     */
    required: z.boolean().default(false),
    description: z.string().max(400).optional()
});

export type WorkflowPort = z.infer<typeof workflowPortSchema>;

// --- the graph -----------------------------------------------------------------------------------

/**
 * What an `agent` node is allowed to do (ADR 0037).
 *
 * Two questions, deliberately separate, because they fail differently. **`authority`** is how much:
 * `read` calls nothing that changes anything, `write` calls what ADR 0035 classifies as automatically
 * approvable and refuses the rest — a `confirm` operation is never parked from inside an agent node,
 * because "it asked me at three in the morning about something a model decided to do" is the outcome
 * the class exists to prevent, and nobody is at the keyboard when a schedule fires.
 *
 * **`reach`** is how far: `everything` is the owner's whole tree, `container` is one container and
 * what is under it. Confinement is enforced per call on the arguments that name a container, which is
 * why an operation that takes none — a search across everything, a note written to the assistant's
 * memory — is simply not offered to a confined node rather than offered and then policed.
 *
 * The pair is on the node, in the document, and drawn on the card. That is ADR 0037's promise kept
 * for a node whose whole point is that nobody wrote down in advance what it would call: you cannot
 * read *which* operations it will use off the graph, and you can read the bound on all of them.
 */
export const workflowAgentAuthoritySchema = z.enum(["read", "write"]);

export type WorkflowAgentAuthority = z.infer<typeof workflowAgentAuthoritySchema>;

export const workflowAgentReachSchema = z.enum(["everything", "container"]);

export type WorkflowAgentReach = z.infer<typeof workflowAgentReachSchema>;

export const workflowNodeSchema = z.object({
    id: z.string().min(1).max(80),
    kind: workflowNodeKindSchema,
    /** Canvas position. Stored with the node because a graph's layout *is* how it is read. */
    x: z.number(),
    y: z.number(),
    /** The person's own name for this step, shown on the node in place of the generated one. */
    label: z.string().max(200).optional(),
    /**
     * Everything the node was configured with: which trigger, which operation, the prompt, the
     * expression, the output schema. Its shape is decided by `kind` and validated by the server when
     * the graph is read for a run — not here, because a half-configured node is a normal state for a
     * canvas somebody is still drawing on and a schema that refused it would make the graph
     * unsavable halfway through authoring it.
     */
    config: z.record(z.string(), z.unknown()).default({})
});

export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

/**
 * A point a wire is made to pass through.
 *
 * Canvas coordinates, the same space a node's `x`/`y` are in, so a bend stays where it was put when
 * the boxes around it move — which is the only behaviour that makes a hand-routed wire worth having.
 */
export const workflowWaypointSchema = z.object({ x: z.number(), y: z.number() });

export type WorkflowWaypoint = z.infer<typeof workflowWaypointSchema>;

export const workflowEdgeSchema = z.object({
    id: z.string().min(1).max(80),
    from: z.string().min(1).max(80),
    fromPort: z.string().min(1).max(80),
    to: z.string().min(1).max(80),
    toPort: z.string().min(1).max(80),
    /**
     * Where the wire bends, in order from the source end.
     *
     * Absent — the ordinary case — means the canvas draws whatever curve it likes between the two
     * handles, which is what it did before this existed and what a wire nobody has touched should go
     * on doing. Present means somebody (or the automatic layout) decided the route, and the canvas
     * has to honour it: a wire that snapped back to a curve after being dragged would read as the
     * drag not having worked.
     *
     * Capped because it is a *route*, not a drawing. Two dozen bends is far past the point where a
     * wire is easier to follow than the graph it is in, and an uncapped array is an invitation for a
     * pointermove handler to write one point per frame into a CRDT.
     */
    waypoints: z.array(workflowWaypointSchema).max(24).optional()
});

export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;

export const workflowGraphSchema = z.object({
    nodes: z.array(workflowNodeSchema),
    edges: z.array(workflowEdgeSchema),
    /**
     * Whether the triggers are live.
     *
     * A workflow is drawn before it is finished, and a half-drawn graph subscribed to "any mail that
     * arrives" is a graph that runs against every mail while somebody is still deciding what it
     * should do. So the subscriptions follow this flag: off, and the only way in is the Run button.
     */
    enabled: z.boolean().default(false)
});

export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;

/** A graph with nothing in it and its triggers off: what a new workflow starts as. */
export const emptyGraph = (): WorkflowGraph => ({ nodes: [], edges: [], enabled: false });

// --- what the editor is offered ------------------------------------------------------------------

/**
 * One entry in the node picker, as the server describes it.
 *
 * The catalogue is **assembled per request**, for the same reason the operation registry is assembled
 * per turn: which operations exist depends on which plugins are installed, and a picker built at boot
 * would offer a capability that has been uninstalled and hide one that has just arrived.
 */
export const workflowNodeTemplateSchema = z.object({
    /** `operate:create_container`, `transform:concat`, `trigger:mail.received`. Unique in the picker. */
    id: z.string().min(1).max(200),
    kind: workflowNodeKindSchema,
    label: z.string().min(1).max(200),
    description: z.string().max(600).default(""),
    icon: z.string().max(120).optional(),
    /** The picker's section: "Triggers", "Containers", "Mail", "Text & numbers". */
    group: z.string().min(1).max(120),
    /** What `node.config` starts as when this template is dropped on the canvas. */
    config: z.record(z.string(), z.unknown()).default({}),
    inputs: z.array(workflowPortSchema).default([]),
    outputs: z.array(workflowPortSchema).default([]),
    /**
     * The class this node's operation is in, when it has one (ADR 0035). Drawn on the node, so a
     * graph's total authority is legible on the canvas rather than only in a run that already
     * happened. Absent for the kinds that call nothing.
     */
    risk: riskSchema.optional(),
    /**
     * A JSON Schema for the node's own configuration form, rendered by the shell's schema form.
     * Absent where the form is bespoke — `analyze`'s output-shape editor is not a field.
     */
    configSchema: z.record(z.string(), z.unknown()).optional()
});

export type WorkflowNodeTemplate = z.infer<typeof workflowNodeTemplateSchema>;

/**
 * A container type, as the editor needs it to guide a `create_container` step.
 *
 * `create_container` takes a `type` and a `fields` object, and for the **agent** that is exactly
 * right: the type list is appended to its description and `fields.ts` filters what comes back against
 * the type's own `agentSchema`. For a **person** drawing a graph it was two free-text boxes and no
 * hint of what either would accept — you had to know that the type is called `calendar-event` and
 * that it wants `start` and `end` rather than `from` and `to`, and the only way to find out was to
 * run the workflow and read the error.
 *
 * The schema was there the whole time. This carries it to the editor, which renders it with the same
 * generated form the shell uses to create one of these by hand — so the two ways of making a calendar
 * event ask for the same fields, in the same words, because they are reading the same declaration.
 */
export const workflowContainerTypeSchema = z.object({
    type: z.string(),
    label: z.string(),
    icon: z.string().optional(),
    /** The type's `agentSchema.create`: what may be set when one is made. Absent means "title only". */
    createSchema: z.record(z.string(), z.unknown()).optional(),
    /**
     * Whether a "New…" menu offers it. The guided create form shows only these; everything else in
     * this list is here to be *known about* rather than to be made — a container node drawn on the
     * canvas may be of any type at all, and the placement rules below are asked about its type.
     */
    offered: z.boolean().default(true),
    /**
     * The two halves of the containment rule (Note.md §2.3), shipped so the canvas can apply it.
     *
     * This is what makes ADR 0037's static check possible: a `create_container` step whose parent is
     * a container node on the canvas has a *known* parent type, and a known parent type plus a known
     * child type is a question with an answer before anything runs. `"*"` means "anywhere" on the
     * left and "anything" on the right, exactly as the registry means them.
     */
    creatableIn: z.array(z.string()).default([]),
    contains: z.array(z.string()).default([])
});

export type WorkflowContainerType = z.infer<typeof workflowContainerTypeSchema>;

export const workflowCatalogueSchema = z.object({
    templates: z.array(workflowNodeTemplateSchema),
    /** Models `analyze` and `agent` may be pointed at. The same list the chat's model selector shows. */
    models: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })).default([]),
    /**
     * The container types on this instance: what a `create_container` step may make, what each of
     * them takes, and where each may live. The last of those is what the canvas checks a placement
     * against (ADR 0037), which is why this is no longer filtered to the offered ones.
     */
    containerTypes: z.array(workflowContainerTypeSchema).default([])
});

export type WorkflowCatalogue = z.infer<typeof workflowCatalogueSchema>;

// --- runs ----------------------------------------------------------------------------------------

/**
 * What a run is doing.
 *
 * `awaiting` is the one that shaped the runner. A `confirm` operation or an `ask` node stops the run
 * *and lets go of the worker* — ADR 0037: "an approval must survive being ignored for an hour and
 * must not block the queue while it waits" — so a parked run is a row, not a promise, and the answer
 * re-enqueues it. Everything else follows from that: node outputs are persisted as they are produced,
 * because a run that resumes an hour later has to find them somewhere.
 */
export const workflowRunStates = ["running", "awaiting", "done", "error", "cancelled"] as const;

export const workflowRunStateSchema = z.enum(workflowRunStates);

export type WorkflowRunState = z.infer<typeof workflowRunStateSchema>;

export const workflowNodeStates = ["pending", "running", "awaiting", "done", "skipped", "error"] as const;

export const workflowNodeStateSchema = z.enum(workflowNodeStates);

export type WorkflowNodeState = z.infer<typeof workflowNodeStateSchema>;

export const workflowRunNodeSchema = z.object({
    nodeId: z.string(),
    kind: workflowNodeKindSchema,
    label: z.string(),
    state: workflowNodeStateSchema,
    /** The operation this node called, when it called one, and the class it ran at. */
    operation: z.string().nullable(),
    risk: riskSchema.nullable(),
    /** One line for the row. "Created “Tuesday”", "no mail matched", "declined". */
    summary: z.string(),
    /**
     * The values on this node's output ports, by port id — the observable half of ADR 0037's history.
     *
     * `analyze`'s **reasoning is not here and never will be**: the record says which shape came out,
     * not what the model thought on the way. That is the ADR's line between record and transcript,
     * and it is enforced by the runner never putting reasoning on a port.
     */
    outputs: z.record(z.string(), z.unknown()).default({}),
    error: z.string().nullable(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable()
});

export type WorkflowRunNode = z.infer<typeof workflowRunNodeSchema>;

export const workflowRunSchema = z.object({
    id: idSchema,
    workflowId: idSchema,
    state: workflowRunStateSchema,
    /** What started it: the trigger's id and the payload it carried. `manual` for the Run button. */
    trigger: z.object({
        id: z.string(),
        label: z.string(),
        payload: z.record(z.string(), z.unknown()).default({})
    }),
    nodes: z.array(workflowRunNodeSchema).default([]),
    error: z.string().nullable(),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable()
});

export type WorkflowRun = z.infer<typeof workflowRunSchema>;

export const workflowRunPageSchema = z.object({
    runs: z.array(workflowRunSchema),
    nextCursor: z.string().nullable()
});

export type WorkflowRunPage = z.infer<typeof workflowRunPageSchema>;

export const startWorkflowRunRequestSchema = z.object({
    /**
     * A payload to start with, in place of a trigger's. For the Run button, and for testing a graph
     * against one particular mail without waiting for another to arrive.
     */
    payload: z.record(z.string(), z.unknown()).optional(),
    /**
     * Which trigger node to enter by — the "pretend this one fired" of the Run button.
     *
     * Without it a graph whose only door is `mail.received` cannot usefully be run by hand: the run
     * enters at that trigger with an empty payload, so the container it was supposed to read is not
     * there and everything downstream is skipped. Naming the node and handing it a payload is what
     * makes an event-driven graph testable at all, which is the difference between a canvas somebody
     * can develop on and one they can only deploy and wait.
     *
     * It must be a **trigger** node of this workflow; the runner refuses anything else, because a run
     * that could start in the middle would skip the very filters that decide whether it should have
     * started.
     *
     * A node id, not a container id — `workflowNodeSchema.id` is any short string, because a graph
     * written by something other than the canvas (a seed script, an import) names its own nodes.
     */
    nodeId: z.string().min(1).max(80).optional()
});

export type StartWorkflowRunRequest = z.infer<typeof startWorkflowRunRequestSchema>;

// --- trigger delivery ----------------------------------------------------------------------------

/**
 * What a plugin service posts when one of its declared triggers fires (ADR 0037 item 5).
 *
 * The platform is the thing that knows who is subscribed; the plugin is the thing that knows a mail
 * arrived. So the service says *what happened, to whom*, and never which workflow should hear it —
 * a service that could name a workflow could run one that its own user cannot see.
 *
 * `userId` is checked against the container the same way a notification's is: a service may report a
 * trigger about a container that user can read, and about nothing else.
 */
export const triggerFiredRequestSchema = z.object({
    /** Must be a trigger this plugin's manifest declares. `mail.received`, `rocketchat.message`. */
    triggerId: z.string().min(1).max(200),
    userId: idSchema,
    /** What it happened to. Null only for a trigger that is not about a container. */
    containerId: idSchema.nullable().optional(),
    /**
     * The trigger's own fields, matched against each subscription's configuration and then handed to
     * the trigger node's output ports. A mail carries `from`, `subject`, `text`.
     */
    payload: z.record(z.string(), z.unknown()).default({}),
    /**
     * A stable id for this occurrence, so a mirror that re-reports the same mail after a reconnect
     * does not run the graph twice. Deduplicated for an hour.
     */
    dedupeKey: z.string().min(1).max(200).optional()
});

export type TriggerFiredRequest = z.infer<typeof triggerFiredRequestSchema>;

export const triggerFiredResponseSchema = z.object({
    /** How many workflows this delivery started. Zero is the ordinary case and not an error. */
    started: z.number().int().min(0)
});

export type TriggerFiredResponse = z.infer<typeof triggerFiredResponseSchema>;
