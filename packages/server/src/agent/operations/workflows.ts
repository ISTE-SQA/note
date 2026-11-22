import { functionDocs, templateKeyOf } from "@note/container-model";
import { requireId } from "./helpers.js";
import type { Operation, OperationDeps } from "./registry.js";
import type { GraphSpec, WorkflowEdgeSpec, WorkflowNodeSpec } from "../../workflows/authoring.js";
import type { WorkflowNodeTemplate, WorkflowPort } from "@note/protocol";

/**
 * Building a workflow, in words (ADR 0057).
 *
 * The assistant could already make a `workflow` container and could then do **nothing at all** with
 * it: a graph is a CRDT the platform owns, `edit_container` writes markdown, and a workflow's content
 * is not markdown — so the honest answer it got was "A workflow has no editable field called content.
 * It accepts: nothing." Measured on 2026-08-21, both models produced a correct five-step design in
 * prose, tried to write it as a bulleted list, were refused, and left an empty box behind. The
 * knowledge was never the missing part; the door was.
 *
 * Two operations, because authoring anything has two halves — finding out what the parts are, and
 * putting them together — and because the first is a `read` and the second is a `write`.
 *
 * **Three, since ADR 0057.** `write_workflow` has said "read the workflow first if you are changing
 * one" since the day it was written, and until now there was nothing that could: a workflow's text
 * projection is its steps as prose (ADR 0036), which has the labels and none of the wiring, so a
 * caller that followed the instruction still rebuilt the graph out of a paraphrase and wrote the
 * ports, the bindings and the trigger's filters back as nothing. `read_workflow` answers in the shape
 * `write_workflow` takes, so changing one step is now read, edit, write instead of reconstruct.
 *
 * They are offered in the **workflow picker** as well, like every other operation, which reads oddly
 * for about a second: a workflow step that writes a workflow. `remember` is in the same position and
 * has been since ADR 0050. The alternative is a flag saying which operations are for which caller,
 * which is a second rule to keep in step with the first, and the picker is a searchable list rather
 * than a menu somebody has to read to the end.
 */

/** The three workflow-authoring operations: look up the parts, read a graph, write one. */
export function workflowOperations(deps: OperationDeps): Operation[] {
    return [listWorkflowStepsOperation(deps), readWorkflowOperation(deps), writeWorkflowOperation(deps)];
}

/** The machine-readable half of a `list_workflow_steps` answer. */
const listStepsResult: Record<string, unknown> = {
    type: "object",
    properties: {
        steps: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    group: { type: "string" },
                    description: { type: "string" },
                    inputs: { type: "array", items: { type: "string" } },
                    outputs: { type: "array", items: { type: "string" } }
                }
            }
        },
        total: { type: "number" }
    }
};

/** What `list_workflow_steps` tells the model it does: the installed steps, searchable, by id. */
const listStepsDescription =
    "The steps a workflow can be built from, with the ports each one takes and gives. " +
    "Search with `q` — a step's name, or what it does. Every step has an id like `read`, " +
    "`analyze`, `operate:create_container` or `trigger:mail.received`, and that id is what " +
    "write_workflow expects. Look here before writing a graph: which triggers and which " +
    "operations exist depends on what is installed.";

/** The arguments of `list_workflow_steps`: optional search words and a page size. */
const listStepsArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        q: { type: "string", description: "Words to match against a step's id, name or description." },
        limit: { type: "number", description: "How many to list. 20 by default, 60 at most." }
    }
};

/** `list_workflow_steps`: the node templates installed on this instance, with their ports and configuration. */
function listWorkflowStepsOperation(deps: OperationDeps): Operation {
    return {
        name: "list_workflow_steps",
        label: "List workflow steps",
        risk: "read",
        // What is installed on this instance, which is the same answer for everybody and about
        // nobody's containers. See `Operation.platformOnly` and `workflows/scope.ts`.
        platformOnly: true,
        description: listStepsDescription,
        args: listStepsArgs,
        result: listStepsResult,
        async run(_ctx, args) {
            const q = String(args.q ?? "")
                .toLowerCase()
                .trim();
            const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 60);
            const all = await deps.workflows.steps();
            const matched = q ? all.filter((template) => matches(template, q)) : all;
            const shown = matched.slice(0, limit);

            const lines = shown.map(stepLine);
            const more =
                matched.length > shown.length
                    ? `\n(${matched.length - shown.length} more; narrow the search with q)`
                    : "";
            // The language comes with the steps that are written in it, and only with those: see
            // `expressionHelp`.
            const help = shown.some(writtenAsAnExpression) ? `\n\n${expressionHelp()}` : "";
            return {
                summary: `${matched.length} steps${q ? ` matching “${q}”` : ""}`,
                detail:
                    shown.length > 0
                        ? `${lines.join("\n")}${more}${help}`
                        : `Nothing matches “${q}”. Try a shorter word, or leave q out to see everything.`,
                value: {
                    steps: shown.map((template) => ({
                        id: template.id,
                        label: template.label,
                        group: template.group,
                        description: template.description,
                        set: settable(template),
                        inputs: template.inputs.map(portOf),
                        outputs: template.outputs.map(portOf)
                    })),
                    total: matched.length
                }
            };
        }
    };
}

/** One installed step as `list_workflow_steps` lists it: id, label, group, ports and settable keys. */
function stepLine(template: WorkflowNodeTemplate): string {
    const fields = settable(template);
    return (
        `- ${template.id} — ${template.label} [${template.group}]\n` +
        `    in: ${ports(template.inputs)}\n` +
        `    out: ${ports(template.outputs)}` +
        (fields.length > 0 ? `\n    set: ${fields.join(", ")}` : "")
    );
}

/** What `read_workflow` tells the model it does, and why it is the read to make before a write. */
const readWorkflowDescription =
    "The graph inside a workflow container, in the shape write_workflow takes: every " +
    "step with its `step` id, its own id, its label and its `config` — bindings and " +
    "trigger filters included — and every wire as from/fromPort/to/toPort. **Read this " +
    "before changing a workflow.** `read_container` answers with the same graph as prose " +
    "for somebody reading it, and prose has no ports in it: rebuilding from that and " +
    "writing it back drops the constants and the filters. Hand the steps and wires back " +
    "to write_workflow with your change made, and keep the `x` and `y` to leave the " +
    "picture where the user arranged it.";

/** The arguments of `read_workflow`: the workflow container. */
const readWorkflowArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string", description: "An existing container of type `workflow`." }
    },
    required: ["containerId"]
};

/** The machine-readable half of a `read_workflow` answer: the graph, as `write_workflow` takes it. */
const readWorkflowResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        title: { type: "string" },
        /** Whether it is live now — which a write would end. */
        enabled: { type: "boolean" },
        steps: { type: "array", items: { type: "object", additionalProperties: true } },
        wires: { type: "array", items: { type: "object", additionalProperties: true } }
    }
};

/** `read_workflow`: a workflow's graph in exactly the shape `write_workflow` takes back. */
function readWorkflowOperation(deps: OperationDeps): Operation {
    return {
        name: "read_workflow",
        label: "Read a workflow",
        risk: "read",
        description: readWorkflowDescription,
        args: readWorkflowArgs,
        result: readWorkflowResult,
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            // `get` resolves the ACL for this user, which is the whole permission check a read needs.
            const container = await deps.containers.get(ctx.userId, containerId);
            if (container.type !== "workflow") {
                throw new Error(`“${container.title}” is a ${container.type}, not a workflow.`);
            }
            const graph = await deps.workflows.read(containerId);
            const spec = {
                steps: graph.nodes.map((node) => ({
                    id: node.id,
                    step: templateKeyOf(node),
                    ...(node.label ? { label: node.label } : {}),
                    // Without the identity keys, which are what `step` already says — the same
                    // line `list_workflow_steps` draws between a step's identity and its settings.
                    // What is left is exactly what a caller has to send back to keep.
                    config: settings(node.config),
                    x: node.x,
                    y: node.y
                })),
                wires: graph.edges.map((edge) => ({
                    from: edge.from,
                    fromPort: edge.fromPort,
                    to: edge.to,
                    toPort: edge.toPort
                }))
            };
            const counts = `${spec.steps.length} step${spec.steps.length === 1 ? "" : "s"} and ${spec.wires.length} wire${spec.wires.length === 1 ? "" : "s"}`;
            const state = graph.enabled
                ? "It is switched **on**, and writing a graph switches it off — say so when you change it."
                : "It is switched off.";
            return {
                summary: `“${container.title}” — ${counts}`,
                detail:
                    graph.nodes.length === 0
                        ? `“${container.title}” is an empty workflow. ${state}`
                        : `“${container.title}”: ${counts}. ${state}\n` +
                          "This is what write_workflow would take back, unchanged:\n" +
                          `\`\`\`json\n${JSON.stringify(spec, null, 4)}\n\`\`\``,
                value: { containerId, title: container.title, enabled: graph.enabled, ...spec }
            };
        }
    };
}

/** The arguments of `write_workflow`: the whole graph, as steps and the wires between them. */
const writeWorkflowArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string", description: "An existing container of type `workflow`." },
        steps: {
            type: "array",
            description: "Every step in the workflow. The ones that were there before are replaced.",
            items: {
                type: "object",
                properties: {
                    id: { type: "string", description: "Your name for this step, used by the wires." },
                    step: { type: "string", description: "A step id from list_workflow_steps." },
                    label: { type: "string", description: "What to call it on the canvas." },
                    config: {
                        type: "object",
                        description: "What this step needs set: a prompt, a condition, an operation's arguments.",
                        additionalProperties: true
                    }
                },
                required: ["id", "step"]
            }
        },
        wires: {
            type: "array",
            description: "What feeds what.",
            items: {
                type: "object",
                properties: {
                    from: { type: "string", description: "The id of the step it comes out of." },
                    fromPort: { type: "string", description: "That step's output port." },
                    to: { type: "string", description: "The id of the step it goes into." },
                    toPort: { type: "string", description: "That step's input port." }
                },
                required: ["from", "fromPort", "to", "toPort"]
            }
        }
    },
    required: ["containerId", "steps"]
};

/** What `write_workflow` tells the model it does: the whole graph, replaced, and left switched off. */
const writeWorkflowDescription =
    "Put steps and wires into a workflow container. Each step names one `step` id from " +
    "list_workflow_steps and an `id` of your own choosing, which is what the wires refer " +
    "to. `config` is that step's own settings — a prompt, a condition, a trigger's " +
    "filters; a constant for an **input port** goes in `config.bindings` keyed by the " +
    "port's name, and anything a wire supplies needs neither. A wire runs from one step's " +
    "output port to another's input port, named as list_workflow_steps names them. " +
    "**This replaces the whole graph** — read_workflow first if you are changing one, and " +
    "send back the steps you mean to keep — " +
    "and it lays the boxes out for you unless you give coordinates. The result tells you " +
    "what is still wrong with it, in the same words the editor shows the user. " +
    "A workflow you write is left switched **off**: only a person turns one on.";

/** The machine-readable half of a `write_workflow` answer: what was written and what is still wrong. */
const writeWorkflowResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        steps: { type: "number" },
        wires: { type: "number" },
        problems: { type: "array", items: { type: "string" } }
    }
};

/** `write_workflow`: a whole graph, checked by {@link readSpec}, written through the workflow author. */
function writeWorkflowOperation(deps: OperationDeps): Operation {
    return {
        name: "write_workflow",
        label: "Write a workflow",
        risk: "write",
        description: writeWorkflowDescription,
        args: writeWorkflowArgs,
        result: writeWorkflowResult,
        async describe(_ctx, args) {
            const count = Array.isArray(args.steps) ? args.steps.length : 0;
            return `Write ${count} step${count === 1 ? "" : "s"} into a workflow`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            // The guard, before anything is read or written. `edit`, like every other write.
            await deps.acl.require(ctx.userId, containerId, "edit");
            const container = await deps.containers.get(ctx.userId, containerId);
            if (container.type !== "workflow") {
                throw new Error(
                    `“${container.title}” is a ${container.type}, not a workflow. ` +
                        "Make one with create_container first."
                );
            }

            const spec = readSpec(args);
            const written = await deps.workflows.write(containerId, spec);

            const problems = written.problems.map(
                (problem) => `${problem.step}: ${problem.message}${problem.fatal ? " (this stops it running)" : ""}`
            );
            const counts = `${written.graph.nodes.length} steps and ${written.graph.edges.length} wires`;
            return {
                summary: `Wrote ${counts} into “${container.title}”`,
                detail:
                    (problems.length > 0
                        ? `Wrote ${counts}. Still to sort out:\n${problems.map((line) => `- ${line}`).join("\n")}`
                        : `Wrote ${counts}. Nothing is missing.`) +
                    (written.wasEnabled
                        ? "\nIt was switched on, and writing a graph switches it off: what was turned on was " +
                          "the graph that was there before. Tell the user, so they can look at this one and " +
                          "turn it back on."
                        : "\nIt is switched off, as every workflow you write is. Only the user can turn it on."),
                value: {
                    containerId,
                    steps: written.graph.nodes.length,
                    wires: written.graph.edges.length,
                    problems
                }
            };
        }
    };
}

/**
 * The arguments as a specification, with the shapes a model gets wrong turned into sentences.
 *
 * Exported for the test that feeds a skill's worked example through it (ADR 0057): an example is only
 * worth shipping if it is the arguments this operation would actually accept, and checking it against
 * a second, similar conversion written in a test would check the wrong thing.
 */
export function readSpec(args: Record<string, unknown>): GraphSpec {
    const steps = args.steps;
    if (!Array.isArray(steps)) {
        throw new Error("`steps` has to be a list of steps.");
    }
    const nodes = steps.map((raw, at): WorkflowNodeSpec => {
        if (typeof raw !== "object" || raw === null) {
            throw new Error(`Step ${at + 1} is not an object.`);
        }
        const step = raw as Record<string, unknown>;
        const id = typeof step.id === "string" ? step.id : "";
        const which = typeof step.step === "string" ? step.step : "";
        if (!id || !which) {
            throw new Error(`Step ${at + 1} needs an "id" of your own and a "step" from list_workflow_steps.`);
        }
        return {
            id,
            step: which,
            ...(typeof step.label === "string" && { label: step.label }),
            ...(isRecord(step.config) && { config: step.config }),
            ...(typeof step.x === "number" && { x: step.x }),
            ...(typeof step.y === "number" && { y: step.y })
        };
    });

    const wires = args.wires ?? [];
    if (!Array.isArray(wires)) {
        throw new Error("`wires` has to be a list of wires.");
    }
    const edges = wires.map((raw, at): WorkflowEdgeSpec => {
        const wire = isRecord(raw) ? raw : {};
        const from = typeof wire.from === "string" ? wire.from : "";
        const fromPort = typeof wire.fromPort === "string" ? wire.fromPort : "";
        const to = typeof wire.to === "string" ? wire.to : "";
        const toPort = typeof wire.toPort === "string" ? wire.toPort : "";
        if (!from || !fromPort || !to || !toPort) {
            throw new Error(`Wire ${at + 1} needs from, fromPort, to and toPort.`);
        }
        return { from, fromPort, to, toPort };
    });

    return { nodes, edges };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What a step is, as opposed to what it takes.
 *
 * `operation`, `trigger` and `preset` are the template's identity — they are what `step` already
 * says — and everything else in its configuration is a decision: a prompt, a condition, a question,
 * an agent's authority, a schedule's cron. Without this line a caller can see a step's ports and has
 * no way to learn that `analyze` has a `schema`, which is the field that decides what its ports even
 * are. Measured: a model that could not see it asked for JSON in the prompt instead, wired
 * `value.urgent`, and built a branch that could never fire.
 */
const identity = new Set(["operation", "trigger", "preset"]);

/** The two kinds that are written in the expression language, as `shapeOf` has it. */
const writtenAsAnExpression = (template: WorkflowNodeTemplate): boolean =>
    template.kind === "branch" || template.kind === "transform";

/**
 * The expression language, for a caller who cannot see the panel that documents it (ADR 0057).
 *
 * A `branch` and a `transform` are the two steps somebody has to *write* rather than configure, and
 * the language they are written in was reachable from one place: the properties panel on the canvas,
 * which draws {@link functionDocs} beside the field. A model building a graph had the catalogue's two
 * worked examples — `value == "now"` on the branch row, `concat(a, " ", b)` on a transform preset —
 * and no way to learn that `contains`, `if` or `coalesce` exist. Measured on 2026-09-16: an assistant
 * asked to tell a one-to-one chat from a group one reported the language as undocumented and offered
 * to guess at the syntax.
 *
 * **Generated from the same table the evaluator uses**, which is the rule this file's other listing
 * follows: a reference typed out in prose here is a second copy that disagrees with the first the day
 * somebody adds a function. It rides on `list_workflow_steps` rather than on an operation of its own
 * because it is not a thing to go looking for — you meet it when you find the step that needs it.
 */
function expressionHelp(): string {
    return [
        "Writing a `branch` condition or a `transform` expression:",
        "",
        "The scope is exactly that step's own input ports — a name outside it is always empty. Text in",
        "double quotes, numbers, `true`, `false`, `null`; `+ - * / %`; `== != < <= > >=`; `&& || !`;",
        "`a ? b : c`; `a.b` and `a[0]` into an object or a list. No methods on values, and no functions",
        "but these:",
        "",
        ...functionDocs.map((entry) => `    ${entry.signature} — ${entry.description}`),
        "",
        'For instance `urgent`, `value == "overdue"`, `contains(text, "invoice")`,',
        '`if(urgent, "red", "blue")`, `coalesce(name, handle)`.'
    ].join("\n");
}

/** A node's configuration without the keys that are its identity — what a caller has to send back. */
function settings(config: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(config).filter(([key]) => !identity.has(key)));
}

function settable(template: WorkflowNodeTemplate): string[] {
    const declared = (template.configSchema?.properties ?? {}) as Record<string, unknown>;
    return [
        ...new Set([
            ...Object.keys(template.config ?? {}).filter((key) => !identity.has(key)),
            ...Object.keys(declared)
        ])
    ];
}

function matches(template: WorkflowNodeTemplate, q: string): boolean {
    const haystack = `${template.id} ${template.label} ${template.group} ${template.description}`.toLowerCase();
    return q.split(/\s+/).every((word) => haystack.includes(word));
}

/** `title* (text), body (text)` — the star is what the step cannot run without. */
const ports = (list: readonly WorkflowPort[]): string => (list.length > 0 ? list.map(portOf).join(", ") : "nothing");

const portOf = (port: WorkflowPort): string => `${port.id}${port.required ? "*" : ""} (${port.type})`;
