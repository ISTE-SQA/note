import type { WorkflowPort, WorkflowPortType } from "@note/protocol";

/**
 * Turning JSON Schemas into ports (ADR 0037: "a node declares input ports with schemas and output
 * ports with schemas").
 *
 * The schemas already exist — an operation declares `args` and `result`, a plugin trigger declares
 * `payloadSchema`, an `analyze` node's author writes an output schema — so a port is *derived* rather
 * than declared a second time. That is the whole point of ADR 0037's item 2: the result schema nobody
 * needed until the runner existed is what makes an operation wireable without anybody writing a node
 * definition for it.
 *
 * One top-level property, one port. Deliberately not recursive: a graph whose wires reach three
 * levels into a result object is a graph nobody can read, and `transform` is the node for digging.
 */

/**
 * Properties whose name means "a container", whatever their JSON Schema type says.
 *
 * Exported since ADR 0055, because it decides two things that must agree: which port the editor draws
 * as a container, and which argument the agent node's confinement checks. Two copies of this set
 * would be a canvas that types a port one way and a gate that confines a different one — and the
 * disagreement would only ever surface as a write landing outside the folder somebody confined it to.
 */
export const containerNames: ReadonlySet<string> = new Set([
    "containerId",
    "parentId",
    "container",
    "targetId",
    "workflowId",
    "calendarId"
]);

/**
 * A property's port type.
 *
 * The name is consulted **before** the type, and only for the container case. A container id is a
 * string in every schema in the product, so typing by JSON Schema alone would make every container
 * port a text port — and the editor would happily let somebody wire a mail subject into a `parentId`.
 * The set above is short, closed, and checked against the operations by `workflows.test.ts`.
 */
export function portTypeFor(name: string, schema: Record<string, unknown> | undefined): WorkflowPortType {
    if (containerNames.has(name)) {
        return "container";
    }
    const type = schema?.type;
    switch (type) {
        case "string":
            return "text";
        case "number":
        case "integer":
            return "number";
        case "boolean":
            return "boolean";
        case "object":
        case "array":
            return "object";
        default:
            // No `type` at all — `result: {}` on `invoke_capability`, whose shape is the capability's
            // business. `any` is the honest answer and connects both ways.
            return "any";
    }
}

function objectProperties(schema: Record<string, unknown> | undefined): Record<string, Record<string, unknown>> {
    const properties = schema?.properties;
    return properties !== null && typeof properties === "object" && !Array.isArray(properties)
        ? (properties as Record<string, Record<string, unknown>>)
        : {};
}

function requiredNames(schema: Record<string, unknown> | undefined): Set<string> {
    const required = schema?.required;
    return new Set(Array.isArray(required) ? required.filter((name): name is string => typeof name === "string") : []);
}

/** A label from a property name: `parentId` → "Parent", `dedupeKey` → "Dedupe key". */
export function labelFor(name: string): string {
    const words = name
        .replace(/Id$/, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[._-]+/g, " ")
        .trim();
    const spaced = words.length > 0 ? words : name;
    return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

/** One port per top-level property of an object schema, in declaration order. */
export function portsFromSchema(
    schema: Record<string, unknown> | undefined,
    options: { required?: boolean } = {}
): WorkflowPort[] {
    const required = options.required === false ? new Set<string>() : requiredNames(schema);
    return Object.entries(objectProperties(schema)).map(([name, property]) => {
        const port: WorkflowPort = {
            id: name,
            label: labelFor(name),
            type: portTypeFor(name, property),
            required: required.has(name)
        };
        const description = property.description;
        if (typeof description === "string" && description.length > 0) {
            port.description = description.slice(0, 400);
        }
        return port;
    });
}

/**
 * The two ports every node has, whatever its kind.
 *
 * They exist for the ordering a data wire cannot express: "notify me once the document has been
 * written" is not a value the notify node needs, it is a *time* at which it should happen. Without
 * them the only way to sequence two nodes is to invent a data dependency between them, which is how
 * graphs grow wires that mean nothing.
 *
 * `after` is never required — a node with nothing wired into it runs as soon as its data is ready,
 * which is the ordinary case and must not need a wire to say so.
 */
export const afterPort: WorkflowPort = {
    id: "after",
    label: "After",
    type: "control",
    required: false,
    description: "Wait until the node wired here has finished."
};

export const donePort: WorkflowPort = {
    id: "done",
    label: "Done",
    type: "control",
    required: false,
    description: "Fires once this node has finished."
};

/**
 * The port a model step fires **instead of** its others when it has failed for good (ADR 0166).
 *
 * A model is the one step whose failure is ordinary rather than a bug — a deployment loading, a
 * gateway busy — and before this a failed model step ended the run, so "notify me about this mail
 * unless it is spam" became "tell me nothing" whenever the model was down. Wire this somewhere and
 * the run carries on down that path; leave it unwired and a failure still ends the run.
 *
 * It carries the error as `text`, so it can go straight into a notification's body as well as into
 * an `after`. Only `analyze` and `agent` have it: every other step failing *is* a bug worth stopping
 * for, and a port on every card would say otherwise.
 */
export const failedPort: WorkflowPort = {
    id: "failed",
    label: "Failed",
    type: "text",
    required: false,
    description: "Fires, with what went wrong, when this step still fails after its retries."
};
