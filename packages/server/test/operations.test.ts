import { describe, expect, it } from "vitest";
import { describeFields, filterAgentFields } from "../src/agent/operations/fields.js";
import { OperationRegistry, PullBudget, type Operation, type OperationContext } from "../src/agent/operations/index.js";
import type { LlmMessage } from "../src/agent/provider.js";
import { outgrown, touchedIn } from "../src/agent/runtime.js";
import { offeredCapabilities, pluginOperations } from "../src/agent/operations/plugins.js";
import { upstreamOperations } from "../src/agent/operations/upstream.js";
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

    /**
     * A capability that only a page implements is not offered, and is refused by name if asked for.
     *
     * `never` and `browserOnly` produce the same silence for two different reasons, and the second one
     * had no expression at all until 2026-08-24: `table.fromCells` was in the list every turn saw, and
     * answered "the dev.note.table service refused that action" every time it was called, because
     * `invoke_capability` goes to a service over `/rpc` and the server has no page. A door with
     * nothing behind it costs a round and teaches nothing — the thing ADR 0057 was written about.
     */
    it("does not offer a capability that only a browser implements", async () => {
        const withBrowserOnly = {
            containers: { row: async () => ({ id: "c", type: "table", title: "Figures" }) },
            types: {
                ready: async () =>
                    new Map([
                        [
                            "table",
                            {
                                type: "table",
                                pluginId: "dev.note.table",
                                capabilities: [
                                    { name: "table.fromCells", description: "…", risk: "write", browserOnly: true },
                                    { name: "table.setCells", description: "…", risk: "write" }
                                ],
                                actions: []
                            }
                        ]
                    ]),
                knownTypes: async () => [
                    {
                        type: "table",
                        pluginId: "dev.note.table",
                        capabilities: [
                            { name: "table.fromCells", description: "…", risk: "write", browserOnly: true },
                            { name: "table.setCells", description: "…", risk: "write" }
                        ],
                        actions: []
                    }
                ]
            }
        } as unknown as OperationDeps;

        const offered = await offeredCapabilities(withBrowserOnly);
        expect(offered.some((line) => line.startsWith("table.setCells"))).toBe(true);
        expect(offered.some((line) => line.startsWith("table.fromCells"))).toBe(false);

        const invoke = pluginOperations(withBrowserOnly).find((entry) => entry.name === "invoke_capability")!;
        await expect(
            invoke.run(turn(0), { containerId: "0198fbb0-0000-7000-8000-000000000000", capability: "table.fromCells" })
        ).rejects.toThrow(/implemented in the browser/);
    });

    it("does not spend the allowance on a call that reads what is already here", async () => {
        // `contacts.search` reads the mirror. It contacts nobody, so it is neither counted nor
        // escalated — charging it would spend the budget on exactly the calls meant to be free.
        expect(await registry.riskOf(capability, turn(8), call)).toBe("read");
        expect(await capability.describe!(turn(8), call)).not.toContain("past the");
    });
});

/**
 * Asking a mirror what it has not fetched, as the assistant (ADR 0062, ADR 0035).
 *
 * Two properties, and the first is the one worth a test: a call that leaves this deployment is a
 * **pull**, whatever it does or does not change, and is bounded per turn like every other one. The
 * second is that the locator is carried, untouched, in both directions — the platform never reads it,
 * and a model that reformats it has broken the round trip.
 */
describe("searching the system behind a mirror", () => {
    const asked: { q: string; limit: number }[] = [];
    const mirrored: unknown[] = [];
    const deps = {
        containers: { row: async () => ({ title: "Alice (GreenMail)" }) },
        upstream: {
            search: async (_userId: string, _containerId: string, query: { q: string; limit: number }) => {
                asked.push(query);
                return {
                    hits: [
                        {
                            id: "INBOX:41",
                            title: "Rewriting the export pipeline",
                            snippet: "the export <mark>pipeline</mark> before the release",
                            by: "Bob Fischer",
                            at: "2026-03-02T09:00:00.000Z",
                            locator: { path: "INBOX", uid: 41 }
                        }
                    ],
                    truncated: true
                };
            },
            mirror: async (_userId: string, _containerId: string, request: { locator: unknown }) => {
                mirrored.push(request.locator);
                return { containerId: "01a035ee-19f9-712e-90ac-6d174ef9dfb3" };
            }
        }
    } as unknown as OperationDeps;

    const operations = upstreamOperations(deps);
    const search = operations.find((entry) => entry.name === "search_upstream")!;
    const copy = operations.find((entry) => entry.name === "mirror_upstream")!;
    const registry = new OperationRegistry(operations);
    const turn = (spent: number): OperationContext => {
        const pulls = new PullBudget(8);
        for (let index = 0; index < spent; index += 1) {
            pulls.spend();
        }
        return { userId: "u", own: new Set(), pulls };
    };
    const call = { containerId: "019ffada-11c3-712f-8cb9-f85e18ce7989", q: "pipeline" };

    it("is a pull, not a read, and spends one of the turn's eight", async () => {
        const ctx = turn(0);

        await search.run(ctx, call);

        // It changes nothing anywhere, which by the letter of the table is `read` — and it is not,
        // because it is a request to somebody else's server, made with the user's credential.
        expect(search.risk).toBe("write");
        expect(ctx.pulls.spent).toBe(1);
    });

    it("asks once the allowance is gone, and says why", async () => {
        expect(await registry.riskOf(search, turn(7), call)).toBe("write");
        expect(await registry.riskOf(search, turn(8), call)).toBe("confirm");
        expect(await search.describe!(turn(8), call)).toContain("past the 8");
        // The approval names the mirror rather than the operation: "search the system behind X" is a
        // question somebody can answer.
        expect(await search.describe!(turn(0), call)).toContain("Alice (GreenMail)");
    });

    it("hands the model prose and keeps the locator whole", async () => {
        const result = await search.run(turn(0), { ...call, limit: 5 });

        expect(asked.at(-1)).toEqual({ q: "pipeline", limit: 5 });
        // The panel's highlight is markup, and a model reads prose.
        expect(result.detail).toContain("the export pipeline before the release");
        expect(result.detail).not.toContain("<mark>");
        // And it says what these rows are, because they are not containers and read_container on one
        // is the mistake this sentence exists to prevent.
        expect(result.detail).toContain("mirror_upstream");
        expect((result.value as { hits: { locator: unknown }[] }).hits[0]!.locator).toEqual({
            path: "INBOX",
            uid: 41
        });
    });

    it("passes the locator back untouched, and counts what it filed as its own", async () => {
        const ctx = turn(0);

        const result = await copy.run(ctx, {
            containerId: call.containerId,
            locator: { path: "INBOX", uid: 41 }
        });

        // Never parsed here: what a mailbox and a uid mean is the mail plugin's business (ADR 0062).
        expect(mirrored.at(-1)).toEqual({ path: "INBOX", uid: 41 });
        expect(ctx.pulls.spent).toBe(1);
        expect(result.value).toEqual({ containerId: "01a035ee-19f9-712e-90ac-6d174ef9dfb3" });
        // Filed by this turn, so undoing it in the same turn is ordinary rather than a confirmation.
        expect(ctx.own.has("01a035ee-19f9-712e-90ac-6d174ef9dfb3")).toBe(true);
    });

    it("offers no way to push anything upstream", () => {
        // §8's rule, stated by absence: pull, never push. A `send` here would be one line and is the
        // line this test exists to stop somebody adding.
        expect(operations.map((entry) => entry.name)).toEqual(["search_upstream", "mirror_upstream"]);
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

    const draftType: ContainerTypeDescriptor = {
        ...eventType,
        type: "mail-draft",
        agentSchema: {
            create: {
                type: "object",
                required: ["title"],
                properties: { title: { type: "string" }, to: { type: "array", items: { type: "string" } } }
            }
        }
    };

    it("reads one of a thing as a list of one", () => {
        // `to: "bob@example.test"` is the same near-miss as `"true"` for a boolean: the right answer
        // in the wrong shape, and worth a coercion rather than a round trip.
        const { fields, malformed } = filterAgentFields(draftType, "create", { title: "x", to: "bob@example.test" });
        expect(fields.config.to).toEqual(["bob@example.test"]);
        expect(malformed).toEqual([]);
    });

    it("says which declared field it could not use, instead of dropping it in silence", () => {
        // The failure this exists for: until 2026-08-24 a value of the wrong kind was discarded by
        // `coerce` and reported by nothing, so a draft addressed to somebody came back addressed to
        // nobody with `create_container` reporting success.
        const { fields, malformed, dropped } = filterAgentFields(draftType, "create", {
            title: "x",
            to: { address: "bob@example.test" }
        });
        expect(malformed).toEqual(["to"]);
        expect(dropped).toEqual([]);
        expect(fields.config.to).toBeUndefined();
    });

    it("treats an explicit null as nothing said rather than as something unusable", () => {
        const { malformed } = filterAgentFields(eventType, "create", { title: "x", start: "y", location: null });
        expect(malformed).toEqual([]);
    });

    it("says where a type goes, not only what it takes", () => {
        // The list in `create_container`'s description. Placement was missing from it entirely, which
        // left being refused as the only way to learn that a draft does not go in a directory.
        expect(describeFields(draftType)).toBe("mail-draft: Event — in calendar — title*: string, to: array");
        // And a property's own description, which is what a plugin author writes it for. Until
        // 2026-08-24 nothing read one: "Who it is addressed to, as e-mail addresses. Nothing is
        // sent." was in a manifest, addressed to the model, and never sent to it.
        const described = {
            ...draftType,
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: {
                        title: { type: "string", description: "The subject line." },
                        to: { type: "array", description: "Who it is addressed to. Nothing is sent." }
                    }
                }
            }
        } as unknown as ContainerTypeDescriptor;
        expect(describeFields(described)).toContain("title*: string (The subject line.)");
        expect(describeFields(described)).toContain("to: array (Who it is addressed to. Nothing is sent.)");
        expect(describeFields({ ...draftType, creatableIn: ["*"], agentSchema: {} })).toBe(
            "mail-draft: Event — in any container that takes one — title only"
        );
    });
});

/**
 * The bound that replaced counting rounds (`agent/runtime.ts`).
 *
 * A chat turn may take twenty-four rounds now, because six was a bound on looking rather than on
 * thinking and turns were ending one call short of the door. Twenty-four rounds is only affordable
 * if something else is the real ceiling: `read_container` answers with up to 20 000 characters, so a
 * limit stated in rounds alone is half a million characters and a provider refusing the request in
 * the middle of a turn.
 */
describe("how large one turn may grow", () => {
    const message = (content: string): LlmMessage => ({ role: "tool", content, toolCallId: "t" });

    it("lets an ordinary turn run", () => {
        expect(outgrown([message("x".repeat(20_000)), message("y".repeat(20_000))])).toBe(false);
    });

    it("stops one whose results have grown past the budget", () => {
        expect(outgrown(Array.from({ length: 5 }, () => message("x".repeat(20_000))))).toBe(true);
    });

    it("counts what the model wrote as well as what it was told", () => {
        // A `write_workflow` call is a whole graph. Counting only `content` would let a turn spend
        // its budget on arguments and discover the ceiling by being refused.
        const graph: LlmMessage = {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c", name: "write_workflow", arguments: "x".repeat(90_000) }]
        };
        expect(outgrown([graph])).toBe(true);
    });
});

describe("what a turn touched", () => {
    /**
     * The factual half of a settlement (ADR 0074). It comes from the record — what the turn created,
     * and what its calls named — so a settlement cannot name a container that was never involved,
     * however the sentence beside it is worded.
     */
    const state = (steps: unknown[], created: string[] = []) =>
        ({ steps, created }) as unknown as Parameters<typeof touchedIn>[0];

    const call = (tool: string, containerId: string, extra: Record<string, unknown> = {}) => ({
        kind: "tool",
        callId: `c-${tool}-${containerId}`,
        tool,
        args: { containerId },
        state: "done",
        summary: "",
        detail: "",
        ...extra
    });

    it("reads how from the operation's name", () => {
        const touched = touchedIn(state([call("read_container", "a"), call("edit_container", "b")]));
        expect(touched).toEqual([
            { containerId: "a", how: "read" },
            { containerId: "b", how: "changed" }
        ]);
    });

    it("lets changing outrank reading, whichever came first", () => {
        // A container that was read and then edited was edited.
        expect(touchedIn(state([call("read_container", "a"), call("edit_container", "a")]))).toEqual([
            { containerId: "a", how: "changed" }
        ]);
        expect(touchedIn(state([call("edit_container", "a"), call("read_container", "a")]))).toEqual([
            { containerId: "a", how: "changed" }
        ]);
    });

    it("reports what the turn made as made, whatever else happened to it", () => {
        // `create_container` names the *parent*, and the thing that was created is in `own`.
        const touched = touchedIn(state([call("create_container", "parent"), call("write", "made")], ["made"]));
        expect(touched).toContainEqual({ containerId: "made", how: "created" });
        expect(touched).toContainEqual({ containerId: "parent", how: "changed" });
    });

    it("leaves out a call that failed or is still waiting", () => {
        // Naming a container a turn tried and failed to change is worse than saying nothing.
        const touched = touchedIn(
            state([call("edit_container", "a", { state: "error" }), call("edit_container", "b", { state: "awaiting" })])
        );
        expect(touched).toEqual([]);
    });

    it("leaves out a call that names no container", () => {
        expect(touchedIn(state([{ kind: "thinking", text: "hmm" }, call("search_containers", "")]))).toEqual([]);
    });
});
