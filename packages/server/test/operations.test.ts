import { describe, expect, it } from "vitest";
import { filterAgentFields } from "../src/agent/operations/fields.js";
import { OperationRegistry, PullBudget, type Operation, type OperationContext } from "../src/agent/operations/index.js";
import { pluginOperations } from "../src/agent/operations/plugins.js";
import type { OperationDeps } from "../src/agent/operations/registry.js";
import type { ContainerTypeDescriptor } from "../src/containers/registry.js";

/**
 * The registry's own rules, without a database (ADR 0035, ADR 0037 item 1).
 *
 * What is under test here is the part that decides *whether* a call happens — the clamp on
 * escalation, the exclusion of `never` from what is offered, and the filter that decides which of a
 * model's arguments reach a container. Whether each individual operation does the right thing to the
 * database is `agent.integration.test.ts`'s subject; this is the gate in front of all of them, and it
 * is worth testing where nothing can be flaky.
 */

const context: OperationContext = { userId: "u", own: new Set(["mine"]), pulls: new PullBudget(8) };

function operation(name: string, partial: Partial<Operation> = {}): Operation {
    return {
        name,
        description: "",
        args: { type: "object" },
        risk: "write",
        run: async () => ({ summary: "", detail: "" }),
        ...partial
    };
}

describe("the operation registry", () => {
    it("does not offer what nobody may call", async () => {
        const registry = new OperationRegistry([
            operation("read_thing", { risk: "read" }),
            operation("send_thing", { risk: "never" })
        ]);
        expect(registry.offered().map((entry) => entry.name)).toEqual(["read_thing"]);
        // Still findable by name, deliberately: a model can produce any string, and "there is no such
        // tool" reads as a spelling mistake and invites a second guess. The gate refuses it instead.
        expect(registry.get("send_thing")?.risk).toBe("never");
    });

    it("lets a call raise its own class", async () => {
        const registry = new OperationRegistry([operation("move", { classify: () => "confirm" })]);
        const move = registry.get("move")!;
        expect(await registry.riskOf(move, context, {})).toBe("confirm");
    });

    it("does not let a call lower its own class", async () => {
        // The direction that matters. An operation declared `confirm` that decides this particular
        // call is only a `read` would be an operation deciding it is safer than its author said —
        // which is precisely what a compromised or careless plugin would want to do.
        const registry = new OperationRegistry([operation("purge", { risk: "confirm", classify: () => "read" })]);
        const purge = registry.get("purge")!;
        expect(await registry.riskOf(purge, context, {})).toBe("confirm");
    });

    it("classifies per call, so the same operation can be two things", async () => {
        const registry = new OperationRegistry([
            operation("rename", {
                classify: (ctx, args) => (ctx.own.has(String(args.containerId)) ? "write" : "confirm")
            })
        ]);
        const rename = registry.get("rename")!;
        expect(await registry.riskOf(rename, context, { containerId: "mine" })).toBe("write");
        expect(await registry.riskOf(rename, context, { containerId: "somebody-elses" })).toBe("confirm");
    });
});

describe("the pull budget", () => {
    it("is spent, and says when it is gone", () => {
        const budget = new PullBudget(2);
        expect(budget.exhausted).toBe(false);
        budget.spend();
        budget.spend();
        // The ninth fetch of a turn is the one ADR 0035 is about: eight bounded pulls in a row is the
        // unbounded fetch the bounds existed to prevent, arrived at slowly.
        expect(budget.exhausted).toBe(true);
        expect(budget.spent).toBe(2);
    });

    /**
     * And the half that was missing: **something has to read the count.** `PullBudget` was written
     * with the operations and nothing ever asked it whether the turn was over budget, so the eight
     * were counted, reported in the transcript, and enforced nowhere — which is a number, not a
     * bound. These two say the ninth call asks and that a local read is not one of the eight.
     */
    const deps = {
        containers: { row: async () => ({ id: "c", type: "rocketchat-channel", title: "General" }) },
        types: {
            ready: async () =>
                new Map([
                    [
                        "rocketchat-channel",
                        {
                            type: "rocketchat-channel",
                            pluginId: "dev.note.rocketchat",
                            capabilities: [{ name: "contacts.search", description: "Find people", risk: "read" }],
                            actions: [{ id: "history", name: "History", description: "One more page", risk: "write" }]
                        }
                    ]
                ])
        }
    } as unknown as OperationDeps;

    const operations = pluginOperations(deps);
    const action = operations.find((entry) => entry.name === "run_action")!;
    const capability = operations.find((entry) => entry.name === "invoke_capability")!;
    const registry = new OperationRegistry(operations);
    const turn = (spent: number): OperationContext => {
        const pulls = new PullBudget(8);
        for (let i = 0; i < spent; i += 1) {
            pulls.spend();
        }
        return { userId: "u", own: new Set(), pulls };
    };
    const call = { containerId: "c", action: "history", capability: "contacts.search" };

    it("lets a bounded pull through until the allowance is gone, then asks", async () => {
        expect(await registry.riskOf(action, turn(7), call)).toBe("write");
        expect(await registry.riskOf(action, turn(8), call)).toBe("confirm");
        // And the approval says why, rather than repeating what the action does and leaving the
        // person to wonder why this one stopped when the last seven did not.
        expect(await action.describe!(turn(8), call)).toContain("past the 8");
    });

    it("answers with the class the manifest declared, rather than the door's own", async () => {
        // The bug this pair was written for: both dispatchers declared `confirm`, and `riskOf` may
        // only raise — so every capability and every action in the product asked, whatever its
        // author had classified it as, and the classes were computed and discarded. The floor is now
        // the least these doors can be, and the manifest supplies the rest.
        expect(await registry.riskOf(capability, turn(0), call)).toBe("read");
        expect(await registry.riskOf(action, turn(0), call)).toBe("write");
        // And a name this instance cannot resolve is still `confirm`, so the low floor loosens
        // nothing: `run` refuses it with the list of names that do exist.
        expect(await registry.riskOf(action, turn(0), { containerId: "c", action: "invented" })).toBe("confirm");
    });

    it("does not spend the allowance on a call that reads what is already here", async () => {
        // `contacts.search` reads the mirror. It contacts nobody, so it is neither counted nor
        // escalated — charging it would spend the budget on exactly the calls meant to be free.
        expect(await registry.riskOf(capability, turn(8), call)).toBe("read");
        expect(await capability.describe!(turn(8), call)).not.toContain("past the");
    });
});

describe("agentSchema", () => {
    const eventType: ContainerTypeDescriptor = {
        type: "calendar-event",
        pluginId: "dev.note.calendar",
        label: "Event",
        icon: "calendar",
        creatableIn: ["calendar"],
        contains: [],
        offered: true,
        referencable: true,
        copyable: true,
        requiresConfiguration: false,
        secrets: [],
        structural: false,
        actions: [],
        capabilities: [],
        agentSchema: {
            create: {
                type: "object",
                required: ["title", "start"],
                properties: {
                    title: { type: "string" },
                    start: { type: "string" },
                    allDay: { type: "boolean" },
                    location: { type: "string" }
                }
            }
        }
    };

    it("drops what the schema does not declare", () => {
        // The worked example from ADR 0035, and the reason the filter exists rather than a sentence
        // in a tool description: `calendar-event` offers no `invitees`, so an event the agent creates
        // has no guest list — not because it was asked not to, but because there is no path.
        const { fields, dropped } = filterAgentFields(eventType, "create", {
            title: "Review",
            start: "2026-09-01T09:00:00.000Z",
            invitees: [{ channel: "mail", address: "someone@example.test" }]
        });
        expect(dropped).toEqual(["invitees"]);
        expect(fields.config).toEqual({ start: "2026-09-01T09:00:00.000Z" });
        expect(fields.config.invitees).toBeUndefined();
    });

    it("reports what the schema requires and the caller left out", () => {
        const { missing } = filterAgentFields(eventType, "create", { title: "Review" });
        expect(missing).toEqual(["start"]);
    });

    it("sorts the three names the platform claims out of the type's own configuration", () => {
        const documentType = {
            ...eventType,
            type: "document",
            agentSchema: {
                create: { type: "object", properties: { title: { type: "string" }, content: { type: "string" } } }
            }
        };
        const { fields } = filterAgentFields(documentType, "create", { title: "Notes", content: "# Hello" });
        expect(fields.title).toBe("Notes");
        expect(fields.content).toBe("# Hello");
        expect(fields.config).toEqual({});
    });

    it("takes a scalar in the wrong shape rather than failing the whole call", () => {
        // A model that answers "true" for a boolean has said the right thing badly, and a round trip
        // to learn that is a round trip spent on nothing. The *name* is still exact — see above.
        const { fields } = filterAgentFields(eventType, "create", { title: "x", start: "y", allDay: "true" });
        expect(fields.config.allDay).toBe(true);
    });

    it("writes nothing for a type that has not described itself", () => {
        const undescribed = { ...eventType, agentSchema: undefined };
        const { fields, dropped } = filterAgentFields(undescribed, "create", { title: "x", anything: 1 });
        expect(fields.title).toBeUndefined();
        expect(dropped).toEqual(["title", "anything"]);
    });
});
