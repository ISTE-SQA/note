import { describe, expect, it, vi } from "vitest";
import { containerArgsOf, scopeCheck, scopedOperations, type AgentScope } from "../src/workflows/scope.js";
import { OperationRegistry, PullBudget, type Operation, type OperationContext } from "../src/agent/operations/index.js";

/**
 * The bound an agent step runs inside (ADR 0055).
 *
 * This is the security-critical half of the feature and it is tested here rather than through the
 * runner on purpose: what matters is the *decision*, and a decision is a pure function of an
 * operation, its arguments and a declared scope. Driving a model to produce a call that reaches
 * outside a folder in order to watch it be refused would be a slower test of a weaker claim.
 *
 * The claim being tested is the one ADR 0055 makes: the bound is enforced by **filtering and
 * checking**, not by asking. So every case below is either "was it offered" or "was the call
 * refused", and none of them involve a prompt.
 */

const ctx: OperationContext = { userId: "u1", own: new Set(), pulls: new PullBudget(8) };

function operation(name: string, risk: Operation["risk"], args: Record<string, unknown> = {}): Operation {
    return {
        name,
        description: name,
        args: { type: "object", properties: args },
        risk,
        run: async () => ({ summary: "done", detail: "done" })
    };
}

/** A tree as a child → parent map, behind the one method the check uses. */
function tree(parents: Record<string, string | null>) {
    return {
        containers: {
            get: async (_userId: string, id: string) => {
                if (!(id in parents)) {
                    throw new Error("no such container");
                }
                return { id, parentId: parents[id] } as never;
            }
        }
    } as never;
}

const everything: AgentScope = { authority: "write", reach: "everything" };
const readOnly: AgentScope = { authority: "read", reach: "everything" };
const confined: AgentScope = { authority: "write", reach: "container", containerId: "folder" };

describe("which operations an agent step is offered", () => {
    const registry = new OperationRegistry([
        operation("read_container", "read", { containerId: {} }),
        operation("create_container", "write", { parentId: {} }),
        operation("delete_container", "confirm", { containerId: {} }),
        operation("search_containers", "read", { query: {} }),
        operation("send_mail", "never", { containerId: {} })
    ]);

    it("offers a read step nothing that changes anything", () => {
        const names = scopedOperations(registry, readOnly).map((entry) => entry.name);
        expect(names).toEqual(["read_container", "search_containers"]);
    });

    it("offers a write step the automatically-approvable classes and never `confirm`", () => {
        const names = scopedOperations(registry, everything).map((entry) => entry.name);
        expect(names).toContain("create_container");
        expect(names).not.toContain("delete_container");
    });

    it("never offers a `never` operation, whatever the authority", () => {
        for (const scope of [readOnly, everything, confined]) {
            expect(scopedOperations(registry, scope).map((entry) => entry.name)).not.toContain("send_mail");
        }
    });

    it("drops what cannot be confined when the step is confined", () => {
        // `search_containers` ranges over everything and takes no container to be held to.
        const names = scopedOperations(registry, confined).map((entry) => entry.name);
        expect(names).not.toContain("search_containers");
        expect(names).toContain("read_container");
    });

    /**
     * The one exemption (ADR 0093), and the reason it is narrow.
     *
     * `read_skill` and `list_workflow_steps` answer about the *instance* — what steps exist, and how
     * to use them — and reach nothing of anybody's. Refusing them was the confinement rule doing
     * something it was never for, and it was refusing them to the caller with nobody to ask.
     */
    it("offers an operation that touches nothing of the owner's, even confined", () => {
        const page: Operation = { ...operation("read_skill", "read", { id: {} }), platformOnly: true };
        const names = scopedOperations(new OperationRegistry([page]), confined).map((entry) => entry.name);
        expect(names).toContain("read_skill");
    });

    it("still drops one that has no container argument and is not declared as reaching nothing", () => {
        const names = scopedOperations(new OperationRegistry([operation("remember", "write", { line: {} })]), {
            authority: "write",
            reach: "container"
        }).map((entry) => entry.name);
        expect(names).toEqual([]);
    });

    it("finds the container-valued arguments by name, as the editor types its ports", () => {
        expect(containerArgsOf(operation("x", "read", { containerId: {}, query: {} }))).toEqual(["containerId"]);
        expect(containerArgsOf(operation("x", "read", { parentId: {}, targetId: {} }))).toEqual([
            "parentId",
            "targetId"
        ]);
        expect(containerArgsOf(operation("x", "read", { query: {} }))).toEqual([]);
    });
});

describe("checking a call that was made anyway", () => {
    const read = operation("read_container", "read", { containerId: {} });
    const write = operation("create_container", "write", { parentId: {} });
    const ask = operation("delete_container", "confirm", { containerId: {} });
    const registry = new OperationRegistry([read, write, ask]);

    // folder → child → grandchild, and `elsewhere` hanging off the root instead.
    const deps = tree({ folder: "root", child: "folder", grandchild: "child", elsewhere: "root", root: null });

    it("refuses a write from a read-only step", async () => {
        const check = scopeCheck(deps, ctx, registry, readOnly);
        await expect(check(write, { parentId: "folder" })).resolves.toMatch(/only read/i);
    });

    it("refuses a `confirm` operation rather than parking it", async () => {
        const check = scopeCheck(deps, ctx, registry, everything);
        // Refused on its *declared* class, before anything is classified — the cheapest of the three
        // checks and the one that catches a call for a tool that was never in the list.
        await expect(check(ask, { containerId: "folder" })).resolves.toMatch(/not something an agent step may do/i);
    });

    /**
     * ADR 0035's point that a class is sometimes a fact about the arguments: `classify` may raise, and
     * a step with `write` authority is stopped by the raise exactly as the chat would have been.
     */
    it("obeys a classify that raises the call to `confirm`", async () => {
        const moody = {
            ...operation("move_container", "write", { containerId: {} }),
            classify: () => "confirm" as const
        };
        const check = scopeCheck(deps, ctx, new OperationRegistry([moody]), everything);
        await expect(check(moody, { containerId: "folder" })).resolves.toMatch(/approve/i);
    });

    it("lets a confined step work on the container it was given", async () => {
        const check = scopeCheck(deps, ctx, registry, confined);
        await expect(check(read, { containerId: "folder" })).resolves.toBeUndefined();
    });

    it("lets a confined step work anywhere below it", async () => {
        const check = scopeCheck(deps, ctx, registry, confined);
        await expect(check(read, { containerId: "grandchild" })).resolves.toBeUndefined();
    });

    it("refuses a container outside the one it was confined to", async () => {
        const check = scopeCheck(deps, ctx, registry, confined);
        await expect(check(read, { containerId: "elsewhere" })).resolves.toMatch(/outside/i);
    });

    it("refuses the root itself, which is above the confinement rather than inside it", async () => {
        const check = scopeCheck(deps, ctx, registry, confined);
        await expect(check(read, { containerId: "root" })).resolves.toMatch(/outside/i);
    });

    it("checks every container argument, not only the first", async () => {
        const move = operation("move_container", "write", { containerId: {}, targetId: {} });
        const check = scopeCheck(deps, ctx, new OperationRegistry([move]), confined);
        // Moving something inside the folder to somewhere outside it is the interesting direction.
        await expect(check(move, { containerId: "child", targetId: "elsewhere" })).resolves.toMatch(/outside/i);
    });

    it("refuses a container it cannot read rather than reporting whether it exists", async () => {
        const check = scopeCheck(deps, ctx, registry, confined);
        await expect(check(read, { containerId: "unknown" })).resolves.toMatch(/outside/i);
    });

    /**
     * The hole this closed, kept as a test because it is the one the shape of the rule invites.
     *
     * `search_containers` declares `container` as an *optional* filter, so it passes the "is it
     * confinable" cut — and a call that simply omits the argument searched everything. Absence has to
     * be a refusal, not a skip.
     */
    it("refuses a call that leaves an optional container argument out", async () => {
        const search = operation("search_containers", "read", { q: {}, container: {} });
        const check = scopeCheck(deps, ctx, new OperationRegistry([search]), confined);
        await expect(check(search, { q: "anything" })).resolves.toMatch(/needs `container`/i);
        // Supplied and inside is the way to use it.
        await expect(check(search, { q: "anything", container: "child" })).resolves.toBeUndefined();
        await expect(check(search, { q: "anything", container: "elsewhere" })).resolves.toMatch(/outside/i);
    });

    it("refuses an operation that cannot be confined, even asked for directly", async () => {
        const search = operation("search_containers", "read", { query: {} });
        const check = scopeCheck(deps, ctx, new OperationRegistry([search]), confined);
        await expect(check(search, { query: "anything" })).resolves.toMatch(/cannot be confined/i);
    });

    it("lets a confined step read a skill, which is about the instance and not about a container", async () => {
        const page: Operation = { ...operation("read_skill", "read", { id: {} }), platformOnly: true };
        const check = scopeCheck(deps, ctx, new OperationRegistry([page]), confined);
        await expect(check(page, { id: "note.core/build-a-workflow" })).resolves.toBeUndefined();
    });

    it("refuses a confined step with no container at all", async () => {
        const check = scopeCheck(deps, ctx, registry, { authority: "read", reach: "container" });
        await expect(check(read, { containerId: "folder" })).resolves.toMatch(/none was given/i);
    });

    it("climbs the tree once per container, however often it is asked", async () => {
        const parents: Record<string, string | null> = { folder: "root", child: "folder", root: null };
        const get = vi.fn(async (_userId: string, id: string) => ({ id, parentId: parents[id] }) as never);
        const check = scopeCheck({ containers: { get } } as never, ctx, registry, confined);

        await check(read, { containerId: "child" });
        const first = get.mock.calls.length;
        await check(read, { containerId: "child" });
        expect(get.mock.calls.length).toBe(first);
    });

    it("does not climb at all when the step is not confined", async () => {
        const get = vi.fn();
        const check = scopeCheck({ containers: { get } } as never, ctx, registry, everything);
        await expect(check(read, { containerId: "anywhere" })).resolves.toBeUndefined();
        expect(get).not.toHaveBeenCalled();
    });
});
