import type { Risk, WorkflowContainerType, WorkflowNode, WorkflowNodeTemplate, WorkflowPort } from "@note/protocol";
import { afterPort, donePort, failedPort, portsFromSchema } from "./workflow-ports.js";

/**
 * What each node kind takes and gives — **one implementation, both sides**.
 *
 * ADR 0037's eight, plus `agent` (ADR 0055) and `container` (ADR 0056).
 *
 * A node's ports are a function of its *configuration*, not of its kind alone: an `operate` node
 * bound to `create_container` has a `parentId` port and one bound to `delete_container` does not. The
 * canvas needs that answer on every pointer move, to decide whether a wire may be drawn; the runner
 * needs the same answer to decide what to pass the operation. If those two disagreed, the editor
 * would be quietly generous about wires the runner then refused — which is the failure ADR 0037's
 * typing exists to prevent, arriving by the back door.
 *
 * So the answer lives here, in a package with no I/O and no framework, and both sides call it.
 *
 * ### The catalogue is the context
 *
 * The one thing this needs and cannot compute is what is *installed*: which triggers exist, which
 * operations exist, what their argument and result schemas are. That is exactly what the node picker
 * already ships to the browser, so the picker's catalogue **is** the context — no second wire format,
 * and no possibility of the editor holding a stale copy of one but not the other.
 *
 * A consequence worth naming: `never` operations are not in the catalogue (ADR 0035 — they are "not
 * offered"), so a graph naming one reports "there is no such operation on this instance" rather than
 * "you may not do that". The runner says the truer sentence, because it has the whole registry. The
 * canvas says the weaker one and refuses the same graph, which is the right trade for not shipping a
 * list of things the product declines to do.
 *
 * ### Two deviations from the ADR's table, both deliberate
 *
 * **`branch` and `ask` pass their value through** rather than emitting bare control. The ADR says a
 * branch "gives control, one way or the other", and control alone turns out not to be enough for the
 * shape every real graph has: find-or-create. Search, ask whether anything was found, and either use
 * what you found or make one — the two arms then have to deliver a container id to the same input,
 * and with pure control there is nothing on the wire to deliver. So `then` and `else` carry the value
 * the branch was given, exactly one of them fires, and downstream of the other is skipped. It is
 * still control; it is control with the value attached.
 *
 * **Every node has `after` and `done`.** See `workflow-ports.ts`.
 */

export interface NodeContext {
    /** What the picker offers, which is what is installed. See the note above. */
    templates: readonly WorkflowNodeTemplate[];
    /**
     * The container types on this instance, for the checks that need to know where a container may
     * live (ADR 0056). Optional, and **absent is not empty**: a caller that has not got the listing
     * yet must not have the planner conclude that no type exists, so every check that reads this
     * treats an empty list as "no answer available" rather than as "nothing is allowed".
     */
    containerTypes?: readonly WorkflowContainerType[];
}

export interface NodeShape {
    inputs: WorkflowPort[];
    outputs: WorkflowPort[];
    risk?: Risk;
    /** Why this node cannot run, in a sentence. Absent when it can. */
    problem?: string;
}

const port = (id: string, label: string, type: WorkflowPort["type"], required = false): WorkflowPort => ({
    id,
    label,
    type,
    required
});

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

/**
 * The picker entry a node came from.
 *
 * Three kinds are parameterised by their configuration and the rest are not, which is why this is a
 * switch rather than a field on the node: a node stores *what it is configured as*, and which picker
 * row that was is derivable. Storing the template id instead would be a second copy of the same fact,
 * and the copy that goes stale when somebody re-picks the operation.
 */
export function templateKeyOf(node: Pick<WorkflowNode, "kind" | "config">): string {
    switch (node.kind) {
        case "trigger":
            return `trigger:${str(node.config.trigger)}`;
        case "operate":
            return `operate:${str(node.config.operation)}`;
        case "transform":
            return `transform:${str(node.config.preset) || "expression"}`;
        // A plain branch is still `branch`; one dropped from a preset row is that row (ADR 0153).
        case "branch":
            return str(node.config.preset) ? `branch:${str(node.config.preset)}` : "branch";
        default:
            return node.kind;
    }
}

const templateOf = (node: WorkflowNode, ctx: NodeContext): WorkflowNodeTemplate | undefined =>
    ctx.templates.find((template) => template.id === templateKeyOf(node));

/**
 * The ports of one node as configured.
 *
 * Never throws, and reports a `problem` instead — a canvas has to draw a node whose operation has
 * been uninstalled, and drawing it with its wires and a red line under it is how somebody finds out.
 * The runner reads the same field and refuses the run.
 */
export function shapeOf(node: WorkflowNode, ctx: NodeContext): NodeShape {
    switch (node.kind) {
        case "trigger": {
            const id = str(node.config.trigger);
            const template = templateOf(node, ctx);
            if (!template) {
                return {
                    inputs: [],
                    outputs: [donePort],
                    problem: id ? `No trigger called ${id} is installed.` : "Choose what starts this workflow."
                };
            }
            // No `after`: a trigger is where a run begins, and a wire into it could only mean a cycle.
            return { inputs: [], outputs: template.outputs.length > 0 ? [...template.outputs] : [donePort] };
        }

        /**
         * A container, named on the canvas (ADR 0056).
         *
         * The one node that is a **value** rather than a step, and its shape says so: no `after`,
         * because there is nothing it could wait for, and no `done`, because "finished" means nothing
         * for a thing that merely is. A trigger already deviates from the two-port rule in the same
         * direction and for the same reason.
         *
         * It is `read` risk rather than none. Running it fetches the container — which is how a
         * reference to something that has since been deleted fails on the node that names it, with
         * the title of the box to point at, rather than three steps later as "no such container".
         */
        case "container": {
            const id = str(node.config.container);
            return {
                inputs: [],
                outputs: [port("container", "Container", "container"), port("title", "Title", "text")],
                risk: "read",
                ...(id === "" && { problem: "This node names no container. Drag one onto the canvas." })
            };
        }

        case "read":
            return {
                inputs: [port("container", "Container", "container", true), afterPort],
                outputs: [
                    port("text", "Text", "text"),
                    port("title", "Title", "text"),
                    port("type", "Type", "text"),
                    port("container", "Container", "container"),
                    donePort
                ],
                risk: "read"
            };

        case "analyze": {
            // Derived from the author's own output schema rather than from the template, because this
            // is the one node whose shape the person writing the graph decides.
            // A field named like one of the fixed ports would be two handles with one id.
            const fields = portsFromSchema(object(node.config.schema), { required: false }).filter(
                (field) => field.id !== failedPort.id
            );
            return {
                inputs: [port("text", "Text", "text", true), afterPort],
                outputs: [...fields, port("result", "Whole answer", "object"), failedPort, donePort],
                ...(fields.length === 0 && {
                    problem: "Describe the answer's shape — one field per thing a later step should use."
                })
            };
        }

        /**
         * The agent node (ADR 0055): a task, and the authority it is allowed to do it with.
         *
         * Its shape is a function of its **configuration**, which is what makes it honest. The risk
         * word on the card is `config.authority`, so a node that may change things says so before it
         * has ever run; and the `container` port appears only when the reach is confined, so the one
         * thing a confined node cannot do is be confined to nothing.
         *
         * The container port is `required` in that case for exactly the same reason. A confined agent
         * with no container is not a wide agent — it is a node with no answer to "inside what", and
         * the planner says so rather than letting the runner decide at three in the morning.
         */
        case "agent": {
            const confined = str(node.config.reach) === "container";
            return {
                /*
                 * Shaped like `analyze`, because it is the same gesture with more authority: the
                 * *instruction* is configuration a person writes once, and the port carries the
                 * **material** it is about. `text` is optional here where `analyze`'s is required —
                 * "every morning, tidy the inbox" is a whole task with nothing wired into it, which
                 * is not true of a node whose only job is to read something.
                 */
                inputs: [
                    port("text", "Material", "text"),
                    ...(confined ? [port("container", "Inside", "container", true)] : []),
                    afterPort
                ],
                outputs: [port("answer", "Answer", "text"), failedPort, donePort],
                risk: str(node.config.authority) === "write" ? "write" : "read",
                ...(str(node.config.task) === "" && { problem: "Say what the agent should do." })
            };
        }

        case "operate": {
            const name = str(node.config.operation);
            const template = templateOf(node, ctx);
            if (!template) {
                return {
                    inputs: [afterPort],
                    outputs: [donePort],
                    problem: name ? `There is no operation called ${name} on this instance.` : "Choose an operation."
                };
            }
            return {
                inputs: [...template.inputs],
                outputs: [...template.outputs],
                ...(template.risk && { risk: template.risk })
            };
        }

        case "branch":
            return {
                inputs: [port("value", "Value", "any", true), afterPort],
                outputs: [
                    port("then", "Yes", "any"),
                    port("else", "No", "any"),
                    port("matched", "Matched", "boolean"),
                    donePort
                ],
                ...(str(node.config.condition) === "" && { problem: "Write the condition to branch on." })
            };

        case "transform": {
            const names = Array.isArray(node.config.inputs)
                ? node.config.inputs.filter((name): name is string => typeof name === "string" && name.length > 0)
                : ["a", "b"];
            return {
                inputs: [...names.map((name) => port(name, name.toUpperCase(), "any")), afterPort],
                outputs: [port("value", "Value", "any"), donePort],
                ...(str(node.config.expression) === "" && { problem: "Write the expression." })
            };
        }

        case "ask":
            return {
                inputs: [port("value", "Value", "any"), afterPort],
                outputs: [port("then", "Yes", "any"), port("else", "No", "any"), donePort],
                risk: "confirm",
                ...(str(node.config.question) === "" && { problem: "Write the question to put to the owner." })
            };

        case "notify":
            return {
                inputs: [
                    port("title", "Title", "text"),
                    port("body", "Body", "text"),
                    port("container", "About", "container"),
                    // Ports rather than plain configuration, so that both can be *decided while the
                    // workflow runs*: the whole point of colouring a notification is to say how much
                    // it matters, and how much something matters is usually the thing a step further
                    // up just worked out. A branch that sends an overdue invoice one way and a paid
                    // one the other wires "red" into one notify node and "green" into the other; a
                    // transform can compute either from what a model answered.
                    //
                    // They are `text` and not an enum type because the port system has no enum, and
                    // an unknown value is harmless at the far end: an icon name lucide does not know
                    // falls back to the default glyph, and a colour outside the palette is dropped
                    // (`runNotify`). Neither is worth failing a run over.
                    port("icon", "Icon", "text"),
                    port("color", "Colour", "text"),
                    afterPort
                ],
                outputs: [donePort],
                risk: "write"
            };
    }
}

/**
 * The default label on a node that has not been renamed.
 *
 * The template's own label for every kind, `operate` included — which it was not, until the catalogue
 * had a readable one to give. It used to return `config.operation` verbatim for an operate node, and
 * that was the right call while the template's label *was* the operation name: printing
 * `create_container` from the template rather than from the config would have been the same string
 * fetched further away.
 *
 * Now that the catalogue writes for a reader (`workflows/catalogue.ts`), the two differ, and the card
 * should say the thing a person recognises. The exact name is not lost: it is the card's detail line
 * directly underneath, which is where somebody debugging a run needs it and where it does not have to
 * be the first thing anybody reads.
 *
 * A node whose operation is not in the catalogue — an uninstalled plugin — still falls through to the
 * raw name below, because a name is a great deal better than "Operation".
 */
export function defaultLabel(node: WorkflowNode, ctx: NodeContext): string {
    const template = templateOf(node, ctx);
    if (template) {
        return template.label;
    }
    switch (node.kind) {
        case "trigger":
            return "Trigger";
        // The container's own title, captured when it was dropped. A container that is renamed
        // afterwards is re-titled on the next run, which reads it (`runContainer`).
        case "container":
            return str(node.config.title) || "Container";
        case "operate":
            return str(node.config.operation) || "Operation";
        case "analyze":
            return "Ask a model";
        case "agent":
            return "Agent";
        case "read":
            return "Read a container";
        case "branch":
            return "Branch";
        case "transform":
            return "Transform";
        case "ask":
            return "Ask a person";
        case "notify":
            return "Notify";
    }
}
