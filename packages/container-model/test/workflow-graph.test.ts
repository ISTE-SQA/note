import { portsConnect, type WorkflowGraph, type WorkflowNode, type WorkflowNodeTemplate } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { plan } from "../src/workflow-graph.js";
import { defaultLabel, shapeOf, templateKeyOf, type NodeContext } from "../src/workflow-nodes.js";
import { labelFor, portsFromSchema, portTypeFor } from "../src/workflow-ports.js";

/**
 * The typed graph, without a server (ADR 0037).
 *
 * This is the code the **canvas** runs on every pointer move and the code the **runner** runs before
 * every execution, and they are the same code on purpose — so what is asserted here is what the
 * editor promises and what the runner enforces, at once. If these two could disagree, the editor
 * would be quietly generous about wires the runner then refused, which is the failure the typing
 * exists to prevent arriving by the back door.
 */

const port = (id: string, type: string, required = false) => ({ id, label: id, type, required });

/** A catalogue small enough to read, shaped exactly like the one the server ships. */
const templates: WorkflowNodeTemplate[] = [
    {
        id: "trigger:mail.received",
        kind: "trigger",
        label: "Mail received",
        description: "",
        group: "Triggers",
        config: { trigger: "mail.received" },
        inputs: [],
        outputs: [
            port("container", "container"),
            port("subject", "text"),
            port("text", "text"),
            port("done", "control")
        ]
    },
    {
        id: "operate:create_container",
        kind: "operate",
        label: "create_container",
        description: "",
        group: "Containers",
        config: { operation: "create_container" },
        inputs: [port("parentId", "container", true), port("title", "text"), port("after", "control")],
        outputs: [port("containerId", "container"), port("done", "control")],
        risk: "write"
    },
    {
        id: "operate:move_container",
        kind: "operate",
        label: "Move",
        description: "",
        group: "Containers",
        config: { operation: "move_container" },
        inputs: [port("containerId", "container", true), port("targetId", "container", true), port("after", "control")],
        outputs: [port("done", "control")],
        risk: "write"
    },
    {
        id: "transform:concat",
        kind: "transform",
        label: "Join text",
        description: "",
        group: "Text & numbers",
        config: { preset: "concat", expression: 'concat(a, " ", b)', inputs: ["a", "b"] },
        inputs: [],
        outputs: []
    },
    {
        id: "branch",
        kind: "branch",
        label: "Branch",
        description: "",
        group: "Logic",
        config: {},
        inputs: [],
        outputs: []
    },
    {
        id: "analyze",
        kind: "analyze",
        label: "Ask a model",
        description: "",
        group: "Steps",
        config: {},
        inputs: [],
        outputs: []
    },
    { id: "read", kind: "read", label: "Read", description: "", group: "Steps", config: {}, inputs: [], outputs: [] }
] as unknown as WorkflowNodeTemplate[];

const ctx: NodeContext = { templates };

/**
 * The types, as the catalogue ships them since ADR 0056 — a directory takes anything, a document
 * takes documents and tables, and a calendar event goes only in a calendar.
 */
const containerTypes = [
    { type: "directory", label: "Folder", offered: true, creatableIn: ["directory"], contains: ["*"] },
    { type: "document", label: "Page", offered: true, creatableIn: ["directory"], contains: ["document", "table"] },
    { type: "calendar-event", label: "Calendar event", offered: true, creatableIn: ["calendar"], contains: [] },
    { type: "excalidraw", label: "Excalidraw drawing", offered: true, creatableIn: ["directory"], contains: [] }
];

const typed: NodeContext = { templates, containerTypes };

const node = (id: string, kind: WorkflowNode["kind"], config: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind,
    x: 0,
    y: 0,
    config
});

const graph = (nodes: WorkflowNode[], edges: Omit<WorkflowGraph["edges"][number], "id">[]): WorkflowGraph => ({
    nodes,
    edges: edges.map((edge, index) => ({ id: `e${index}`, ...edge })),
    enabled: true
});

describe("a port's type comes from the schema, except where the name knows better", () => {
    it("reads JSON Schema types", () => {
        expect(portTypeFor("title", { type: "string" })).toBe("text");
        expect(portTypeFor("limit", { type: "integer" })).toBe("number");
        expect(portTypeFor("allDay", { type: "boolean" })).toBe("boolean");
        expect(portTypeFor("hits", { type: "array" })).toBe("object");
        // `result: {}` on `invoke_capability` — the shape is the capability's business.
        expect(portTypeFor("result", {})).toBe("any");
    });

    it("types a container id as a container even though the schema says string", () => {
        // The whole reason the name is consulted: every container id in the product is a string, so
        // typing by schema alone would let a mail's subject be wired into `parentId`.
        expect(portTypeFor("parentId", { type: "string" })).toBe("container");
        expect(portTypeFor("containerId", { type: "string" })).toBe("container");
        expect(portTypeFor("subject", { type: "string" })).toBe("text");
    });

    it("makes a label out of a property name", () => {
        expect(labelFor("parentId")).toBe("Parent");
        expect(labelFor("dedupeKey")).toBe("Dedupe key");
        expect(labelFor("q")).toBe("Q");
    });

    it("carries `required` through from the schema", () => {
        const ports = portsFromSchema({
            type: "object",
            required: ["parentId"],
            properties: { parentId: { type: "string" }, title: { type: "string" } }
        });
        expect(ports.find((entry) => entry.id === "parentId")?.required).toBe(true);
        expect(ports.find((entry) => entry.id === "title")?.required).toBe(false);
    });
});

describe("what may be wired to what", () => {
    it("refuses two different value types", () => {
        expect(portsConnect("text", "container")).toBe(false);
        expect(portsConnect("number", "text")).toBe(false);
    });

    it("lets `any` connect either way", () => {
        expect(portsConnect("any", "container")).toBe(true);
        expect(portsConnect("text", "any")).toBe(true);
    });

    it("takes anything into a control input and nothing out of a control output", () => {
        // A control input asks "did this happen", which every port can answer; a control output
        // carries no value, so feeding it to a text input would render `undefined` into a document.
        expect(portsConnect("text", "control")).toBe(true);
        expect(portsConnect("any", "control")).toBe(true);
        expect(portsConnect("control", "control")).toBe(true);
        expect(portsConnect("control", "text")).toBe(false);
        expect(portsConnect("control", "any")).toBe(false);
    });
});

describe("a container is a node, not a box in a panel", () => {
    /** ADR 0056: it is a value, so it waits for nothing and finishes at no particular moment. */
    it("has no `after` and no `done`", () => {
        const shape = shapeOf(node("c", "container", { container: "c1", containerType: "directory" }), ctx);
        expect(shape.inputs).toEqual([]);
        expect(shape.outputs.map((port) => port.id)).toEqual(["container", "title"]);
        expect(shape.risk).toBe("read");
        expect(shape.problem).toBeUndefined();
    });

    it("says so when it names nothing", () => {
        expect(shapeOf(node("c", "container", {}), ctx).problem).toMatch(/names no container/i);
    });

    /** The card's title is the container's, captured when it was dropped. */
    it("is labelled with the container's title", () => {
        expect(defaultLabel(node("c", "container", { title: "Projects" }), ctx)).toBe("Projects");
        expect(defaultLabel(node("c", "container", {}), ctx)).toBe("Container");
    });
});

describe("a node's shape follows its configuration", () => {
    it("takes an operate node's ports from the catalogue entry for the operation it names", () => {
        const shape = shapeOf(node("n", "operate", { operation: "create_container" }), ctx);
        expect(shape.inputs.map((entry) => entry.id)).toEqual(["parentId", "title", "after"]);
        expect(shape.outputs.map((entry) => entry.id)).toEqual(["containerId", "done"]);
        expect(shape.risk).toBe("write");
        expect(shape.problem).toBeUndefined();
    });

    it("reports an operation that is not installed rather than throwing", () => {
        // The canvas has to draw a node whose plugin was uninstalled, wires and all.
        const shape = shapeOf(node("n", "operate", { operation: "wiki.vandalise" }), ctx);
        expect(shape.problem).toMatch(/no operation called wiki.vandalise/i);
        expect(shape.inputs.map((entry) => entry.id)).toEqual(["after"]);
    });

    it("derives an analyze node's outputs from the shape its author wrote", () => {
        const shape = shapeOf(
            node("n", "analyze", {
                schema: { type: "object", properties: { summary: { type: "string" }, urgent: { type: "boolean" } } }
            }),
            ctx
        );
        expect(shape.outputs.map((entry) => entry.id)).toEqual(["summary", "urgent", "result", "failed", "done"]);
        expect(shape.outputs.find((entry) => entry.id === "urgent")?.type).toBe("boolean");
    });

    it("gives both model steps a failure port, and no other step one", () => {
        // ADR 0166: a model failing is ordinary, so it gets a path; anything else failing is a bug.
        const analyze = shapeOf(node("n", "analyze", { schema: { type: "object", properties: { failed: {} } } }), ctx);
        expect(analyze.outputs.filter((entry) => entry.id === "failed")).toHaveLength(1);
        expect(analyze.outputs.find((entry) => entry.id === "failed")?.type).toBe("text");
        const agent = shapeOf(node("n", "agent", { task: "tidy" }), ctx);
        expect(agent.outputs.map((entry) => entry.id)).toEqual(["answer", "failed", "done"]);
        const branch = shapeOf(node("n", "branch", { condition: "value" }), ctx);
        expect(branch.outputs.some((entry) => entry.id === "failed")).toBe(false);
    });

    it("lets a model step's failure be wired into the step a branch also reaches", () => {
        // The production graph: notify unless spam — and notify anyway when the model cannot say.
        const graph = {
            enabled: true,
            nodes: [
                node("t", "trigger", { trigger: "mail.received" }),
                node("a", "analyze", { schema: { type: "object", properties: { summary: { type: "string" } } } }),
                node("b", "branch", { condition: 'value == "SKIP"' }),
                node("n", "notify", {})
            ],
            edges: [
                { id: "e1", from: "t", fromPort: "text", to: "a", toPort: "text" },
                { id: "e2", from: "a", fromPort: "summary", to: "b", toPort: "value" },
                { id: "e3", from: "b", fromPort: "else", to: "n", toPort: "after" },
                { id: "e4", from: "a", fromPort: "failed", to: "n", toPort: "after" }
            ]
        };
        const planned = plan(graph, ctx);
        expect(planned.problems.filter((problem) => problem.edgeId)).toEqual([]);
        expect(
            planned.nodes
                .get("n")
                ?.incoming.get("after")
                ?.map((edge) => edge.id)
        ).toEqual(["e3", "e4"]);
    });

    it("asks for a shape when the analyze node has none", () => {
        expect(shapeOf(node("n", "analyze", { schema: {} }), ctx).problem).toMatch(/shape/i);
    });

    it("gives a transform the input ports its expression refers to", () => {
        const shape = shapeOf(node("n", "transform", { expression: "a + b", inputs: ["a", "b"] }), ctx);
        expect(shape.inputs.map((entry) => entry.id)).toEqual(["a", "b", "after"]);
        expect(shape.outputs.map((entry) => entry.id)).toEqual(["value", "done"]);
    });

    it("gives a branch two arms that carry the value", () => {
        // The deviation from ADR 0037's table: control *with the value attached*, which is what makes
        // find-or-create expressible.
        const shape = shapeOf(node("n", "branch", { condition: "value" }), ctx);
        expect(shape.outputs.map((entry) => entry.id)).toEqual(["then", "else", "matched", "done"]);
        expect(shape.outputs.find((entry) => entry.id === "then")?.type).toBe("any");
    });

    it("gives a trigger no inputs at all", () => {
        // A wire into a trigger could only be a cycle.
        expect(shapeOf(node("n", "trigger", { trigger: "mail.received" }), ctx).inputs).toEqual([]);
    });

    it("derives which picker row a node came from rather than storing it", () => {
        expect(templateKeyOf(node("n", "operate", { operation: "create_container" }))).toBe("operate:create_container");
        expect(templateKeyOf(node("n", "trigger", { trigger: "mail.received" }))).toBe("trigger:mail.received");
        expect(templateKeyOf(node("n", "transform", {}))).toBe("transform:expression");
        expect(templateKeyOf(node("n", "notify", {}))).toBe("notify");
    });
});

describe("planning a graph", () => {
    it("orders nodes so every step follows what feeds it", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("c", "operate", { operation: "create_container", bindings: { parentId: "x" } })
                ],
                [{ from: "t", fromPort: "subject", to: "c", toPort: "title" }]
            ),
            ctx
        );
        expect(result.order).toEqual(["t", "c"]);
        expect(result.fatal).toBe(false);
    });

    /**
     * An expression that reads a name the step has not got (ADR 0057).
     *
     * The failure it prevents is a silent one: an unknown name is `null`, `truthy(null)` is false,
     * and the branch takes the same arm for ever. Nothing errors and the run history shows a step
     * that said "no".
     */
    describe("a name the step will never have", () => {
        /** Only what this check says: an unwired graph has its own complaints and they are not these. */
        const condition = (source: string) =>
            plan(graph([node("b", "branch", { condition: source })], []), ctx).problems.filter((problem) =>
                problem.message.includes("this step has")
            );

        it("says so, and says what the step does have", () => {
            const [problem] = condition("URGENT");

            expect(problem!.message).toContain("URGENT is not something this step has");
            expect(problem!.message).toContain("It has: value, after");
            // The example matters: told only that the name was wrong, a model quoted it — which
            // parses, is a constant, and turned a branch that never fired into one that always did.
            expect(problem!.message).toContain('value == "urgent"');
        });

        it("leaves an expression that only reads its own inputs alone", () => {
            expect(condition('value == "now"')).toEqual([]);
            // A function's name is not a variable, and `true` is a literal rather than a free name.
            expect(condition('contains(lower(value), "urgent") == true')).toEqual([]);
        });

        it("is not fatal: the step still runs, it just always takes the same arm", () => {
            expect(condition("URGENT")[0]!.fatal).toBe(false);
        });

        it("says nothing about an expression that will not parse — that is the other check", () => {
            expect(condition("value ==")).toEqual([]);
        });

        it("catches the answer to the first message: a constant decides nothing either", () => {
            const [problem] = plan(graph([node("b", "branch", { condition: '"urgent"' })], []), ctx).problems.filter(
                (candidate) => candidate.message.includes("decides the same way")
            );

            expect(problem!.message).toContain("reads none of the step's inputs");
            expect(problem!.fatal).toBe(false);
            // A transform is left alone: `today()` is a perfectly good expression that reads nothing.
            expect(
                plan(graph([node("t", "transform", { expression: "today()", inputs: [] })], []), ctx).problems.filter(
                    (candidate) => candidate.message.includes("decides the same way")
                )
            ).toEqual([]);
        });
    });

    /**
     * Reaching into a wire that does not carry an object (ADR 0057).
     *
     * The one in this family that needs the edges: whether `value.urgent` means anything depends on
     * what is plugged into `value`.
     */
    describe("a property of something that is not an object", () => {
        const analyzing = (fromPort: string) =>
            plan(
                graph(
                    [
                        node("a", "analyze", {
                            prompt: "Is it urgent?",
                            schema: {
                                type: "object",
                                properties: { summary: { type: "string" }, urgent: { type: "boolean" } }
                            }
                        }),
                        node("b", "branch", { condition: "value.urgent == true" })
                    ],
                    [{ from: "a", fromPort, to: "b", toPort: "value" }]
                ),
                ctx
            ).problems.filter((problem) => problem.message.includes("always empty"));

        it("says which wire it is and what it actually carries", () => {
            const [problem] = analyzing("urgent");

            expect(problem!.message).toContain("which carries boolean");
            expect(problem!.message).toContain("value.urgent is always empty");
            expect(problem!.fatal).toBe(false);
        });

        it("leaves the wire that does carry the whole answer alone", () => {
            expect(analyzing("result")).toEqual([]);
        });
    });

    /**
     * Placements the canvas can be certain about before anything runs (ADR 0056).
     *
     * Every case here needs *both* ends to be knowable: the type comes from the create step's own
     * configuration, and the parent from a container node, which is a container somebody dropped and
     * therefore a fact about the picture rather than about the run.
     */
    describe("a placement it can check without running", () => {
        const creating = (parentType: string, type: string) =>
            plan(
                graph(
                    [
                        node("t", "trigger", { trigger: "mail.received" }),
                        node("p", "container", { container: "c1", title: "Somewhere", containerType: parentType }),
                        node("c", "operate", { operation: "create_container", bindings: { type } })
                    ],
                    [{ from: "p", fromPort: "container", to: "c", toPort: "parentId" }]
                ),
                typed
            );

        it("refuses a type the parent will not hold, and says so in both their names", () => {
            const problems = creating("document", "calendar-event").problems;
            expect(problems.map((problem) => problem.message)).toContain(
                "A Calendar event cannot be created in a Page."
            );
            // Non-fatal: this step fails when it is reached, and the rest of the graph still runs.
            expect(problems.every((problem) => !problem.fatal)).toBe(true);
        });

        /** The sentence is read by a person, so "a Page" and "an Excalidraw drawing". */
        it("gets the article right", () => {
            expect(creating("document", "excalidraw").problems.map((problem) => problem.message)).toContain(
                "An Excalidraw drawing cannot be created in a Page."
            );
        });

        it("says nothing about a placement both ends allow", () => {
            expect(creating("directory", "document").problems).toEqual([]);
        });

        it("names a container type this instance has never heard of", () => {
            expect(creating("directory", "calender-event").problems.map((problem) => problem.message)).toContain(
                "There is no container type called calender-event on this instance."
            );
        });

        it("checks a move the same way, in the direction that matters", () => {
            const moving = (from: string, to: string) =>
                plan(
                    graph(
                        [
                            node("t", "trigger", { trigger: "mail.received" }),
                            node("a", "container", { container: "c1", containerType: from }),
                            node("b", "container", { container: "c2", containerType: to }),
                            node("m", "operate", { operation: "move_container" })
                        ],
                        [
                            { from: "a", fromPort: "container", to: "m", toPort: "containerId" },
                            { from: "b", fromPort: "container", to: "m", toPort: "targetId" }
                        ]
                    ),
                    typed
                ).problems.map((problem) => problem.message);

            expect(moving("calendar-event", "document")).toContain("A Calendar event cannot be moved into a Page.");
            expect(moving("document", "directory")).toEqual([]);
        });

        /**
         * The parent has to be *knowable*, and only a container node makes it so. Everything else on
         * the canvas carries an id whose type is decided while the graph runs.
         */
        it("says nothing when the parent comes down a wire from a trigger", () => {
            const result = plan(
                graph(
                    [
                        node("t", "trigger", { trigger: "mail.received" }),
                        node("c", "operate", { operation: "create_container", bindings: { type: "calendar-event" } })
                    ],
                    [{ from: "t", fromPort: "container", to: "c", toPort: "parentId" }]
                ),
                typed
            );
            expect(result.problems).toEqual([]);
        });

        /**
         * No listing is not an empty listing. The canvas plans on every keystroke, including in the
         * moment before the catalogue has landed, and a planner that concluded "there is no such type"
         * from "I have not been told any types" would underline every create step in red on load.
         */
        it("checks nothing at all before the type list has arrived", () => {
            const result = plan(
                graph(
                    [
                        node("t", "trigger", { trigger: "mail.received" }),
                        node("p", "container", { container: "c1", containerType: "document" }),
                        node("c", "operate", { operation: "create_container", bindings: { type: "calendar-event" } })
                    ],
                    [{ from: "p", fromPort: "container", to: "c", toPort: "parentId" }]
                ),
                ctx
            );
            expect(result.problems).toEqual([]);
        });
    });

    it("names every node in a loop, and refuses to run", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("a", "transform", { expression: "a", inputs: ["a"] }),
                    node("b", "transform", { expression: "a", inputs: ["a"] })
                ],
                [
                    { from: "a", fromPort: "value", to: "b", toPort: "a" },
                    { from: "b", fromPort: "value", to: "a", toPort: "a" }
                ]
            ),
            ctx
        );
        expect(result.fatal).toBe(true);
        expect(result.order).toEqual([]);
        // Naming them is the difference between "this graph has a loop" and a ring drawn round the
        // boxes that are in it.
        expect(
            result.problems
                .filter((problem) => problem.fatal)
                .map((problem) => problem.nodeId)
                .sort()
        ).toEqual(["a", "b"]);
    });

    it("refuses a node wired to itself", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("a", "transform", { expression: "a", inputs: ["a"] })
                ],
                [{ from: "a", fromPort: "value", to: "a", toPort: "a" }]
            ),
            ctx
        );
        expect(result.fatal).toBe(true);
    });

    it("reports a wire between incompatible ports without stopping the rest", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("c", "operate", { operation: "create_container" })
                ],
                [{ from: "t", fromPort: "subject", to: "c", toPort: "parentId" }]
            ),
            ctx
        );
        expect(result.fatal).toBe(false);
        expect(result.problems.some((problem) => /carries text/i.test(problem.message))).toBe(true);
        // And the wire is not counted as feeding the port, so the missing-input problem is reported
        // too — which is the more useful of the two complaints.
        expect(result.problems.some((problem) => /needs Parent/i.test(problem.message))).toBe(true);
    });

    it("reports a wire to a port that has stopped existing", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("c", "operate", { operation: "create_container" })
                ],
                [{ from: "t", fromPort: "attachments", to: "c", toPort: "title" }]
            ),
            ctx
        );
        expect(result.problems.some((problem) => /no longer has an output/i.test(problem.message))).toBe(true);
        expect(result.fatal).toBe(false);
    });

    it("accepts a required input answered by the properties panel instead of by a wire", () => {
        const withBinding = plan(
            graph(
                [
                    node("c", "operate", { operation: "create_container", bindings: { parentId: "abc" } }),
                    node("t", "trigger", { trigger: "mail.received" })
                ],
                []
            ),
            ctx
        );
        expect(withBinding.problems.some((problem) => /needs Parent/i.test(problem.message))).toBe(false);

        const without = plan(
            graph(
                [
                    node("c", "operate", { operation: "create_container" }),
                    node("t", "trigger", { trigger: "mail.received" })
                ],
                []
            ),
            ctx
        );
        expect(without.problems.some((problem) => /needs Parent/i.test(problem.message))).toBe(true);
    });

    it("insists on a trigger", () => {
        const result = plan(graph([node("a", "transform", { expression: "1", inputs: [] })], []), ctx);
        expect(result.fatal).toBe(true);
        expect(result.problems.some((problem) => /trigger/i.test(problem.message))).toBe(true);
    });

    it("says nothing about an empty canvas", () => {
        const result = plan(graph([], []), ctx);
        expect(result.problems).toEqual([]);
        expect(result.fatal).toBe(false);
    });

    it("reports an expression that cannot be read, on the node it is on", () => {
        const result = plan(
            graph(
                [
                    node("t", "trigger", { trigger: "mail.received" }),
                    node("a", "transform", { expression: "a +", inputs: ["a"] })
                ],
                []
            ),
            ctx
        );
        expect(result.problems.find((problem) => problem.nodeId === "a")).toBeDefined();
        expect(result.fatal).toBe(false);
    });
});
