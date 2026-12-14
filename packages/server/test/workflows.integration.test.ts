import { plan, putEdge, putNode, setEnabled } from "@note/container-model";
import type { WorkflowContainerType, WorkflowNode, WorkflowNodeTemplate } from "@note/protocol";
import { eq, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ProviderError } from "../src/agent/provider.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import {
    aclGrants,
    identities,
    notifications,
    plugins,
    users,
    workflowRunNodes,
    workflowRuns,
    workflowTriggers
} from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { readSpec } from "../src/agent/operations/workflows.js";
import { platformSkills } from "../src/agent/skills/platform.js";
import { build } from "../src/workflows/authoring.js";
import { nextDue } from "../src/workflows/index.js";

/**
 * Workflows against a real Postgres (ADR 0037).
 *
 * The centrepiece is the request that prompted the whole design: **a mail arrives, a model summarises
 * it, and the summary is filed in the document for the day it was received — creating that document
 * if it is not there yet.** It is built here as a graph and run twice, because the second run is the
 * one that proves the find-or-create branch: the first makes the document, the second must find it.
 *
 * Everything else here is a property that graph depends on and that would be invisible if only the
 * happy path were tested — that the arm of a branch which did not fire is *skipped* rather than run,
 * that a subscription is derived from the graph rather than written, that a plugin cannot fire a
 * trigger it does not declare, and that a `confirm` operation runs rather than asking (ADR 0035).
 *
 * The model is the mock provider. Its structured-output answer fills a string field with the first
 * line of what it was given, which is what lets the assertions follow a real value the whole way
 * through the graph rather than merely observing that a string arrived.
 */

const prefix = `wtest-${Date.now()}`;
const password = "test-password-not-secret";
/**
 * A plugin of this suite's own, for the one test that needs a service token.
 *
 * Emphatically **not** whichever plugin the instance happens to have installed. Issuing a service
 * token invalidates the previous one (`PluginRegistry.issueServiceToken`), and a plugin row is
 * instance-global on the one development database every suite shares — so a test that took
 * `list()[0]` and re-issued its credential invalidated the token another file was holding, and
 * `accounts.integration.test.ts` failed about one run in five with "Invalid service token" on a
 * request nothing had touched. A credential is only a test's to rotate if the test made it.
 */
const pluginId = "dev.note.wtest";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let rootId: string;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function createUser(user: { id: string; email: string }): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

/** A workflow container with a graph written into its document, and its subscriptions derived. */
async function makeWorkflow(
    nodes: WorkflowNode[],
    edges: { from: string; fromPort: string; to: string; toPort: string }[],
    options: { enabled?: boolean; title?: string } = {}
): Promise<string> {
    const container = await containers.create(owner.id, {
        type: "workflow",
        parentId: rootId,
        title: options.title ?? "Test workflow"
    });
    await app.server.crdtService.mutate(container.id, "content", (doc) => {
        for (const node of nodes) {
            putNode(doc, node);
        }
        for (const edge of edges) {
            putEdge(doc, { id: uuidv7(), ...edge });
        }
        setEnabled(doc, false);
    });
    // Turned on as the sync socket turns it on: a person's update, so the owner is its enabler.
    if (options.enabled) {
        await switchAs(container.id, owner.id, true);
    }
    // The subscriptions are derived on a settle. Tests do not wait for one — they ask for the
    // derivation directly, which is the same call the settle hook makes.
    await app.server.workflows.onSettled(container.id, "content");
    return container.id;
}

/**
 * Flips a workflow's `enabled` as a person's update over the sync socket does: built on a peer of the
 * server's document and applied with the signed-in user as its writer (`SyncHub.update`).
 */
async function switchAs(workflowId: string, userId: string, enabled: boolean): Promise<void> {
    const peer = new LoroDoc();
    peer.import((await app.server.crdtService.document(workflowId, "content")).export({ mode: "snapshot" }));
    const from = peer.oplogVersion();
    setEnabled(peer, enabled);
    peer.commit();
    await app.server.crdtService.applyUpdate(
        workflowId,
        "content",
        peer.export({ mode: "update", from }),
        `${prefix}-peer`,
        userId
    );
}

/** Runs a workflow to completion (or to its park) and answers with the run as the API reports it. */
async function run(workflowId: string, payload: Record<string, unknown> = {}, nodeId?: string) {
    const started = await app.server.inject({
        method: "POST",
        url: `/api/workflows/${workflowId}/runs`,
        headers: auth(owner.token),
        payload: { payload, ...(nodeId && { nodeId }) }
    });
    expect(started.statusCode).toBe(202);
    const runId = started.json().runId as string;
    await app.server.jobs.idle();
    return readRun(workflowId, runId);
}

/**
 * Waits for a run to reach a state it will not leave on its own.
 *
 * `jobs.idle()` is not enough after an approval: answering resolves a promise, and the enqueue that
 * resumes the run happens on the microtask after it — so the queue can be idle a moment *before* the
 * work it is about to be given exists. That is the runner working as designed (a parked run is a row
 * and the answer is what starts it again), so the test waits for the outcome rather than for a queue.
 */
async function settle(workflowId: string, runId: string) {
    const deadline = Date.now() + 15_000;
    for (;;) {
        await app.server.jobs.idle();
        const outcome = await readRun(workflowId, runId);
        if (!["running", "awaiting"].includes(outcome.state) || Date.now() > deadline) {
            return outcome;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

async function readRun(workflowId: string, runId: string) {
    const response = await app.server.inject({
        method: "GET",
        url: `/api/workflows/${workflowId}/runs/${runId}`,
        headers: auth(owner.token)
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
        id: string;
        state: string;
        error: string | null;
        trigger: { id: string; label: string; payload: Record<string, unknown> };
        nodes: { nodeId: string; state: string; summary: string; outputs: Record<string, unknown> }[];
    };
}

const node = (id: string, kind: WorkflowNode["kind"], config: Record<string, unknown>, x = 0): WorkflowNode => ({
    id,
    kind,
    x: x * 240,
    y: 0,
    config
});

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        LLM_PROVIDER: "mock",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    containers = app.server.containerService;

    for (const user of [owner, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    stranger.token = await login(stranger);
    rootId = (await containers.ensureUserRoot(owner.id)).id;

    // Straight into the table rather than through `POST /api/plugins`: the install path fetches the
    // manifest from the plugin's own origin, and this needs a row rather than a server. It declares
    // no triggers, which is what the test below is about.
    await db
        .insert(plugins)
        .values({
            id: pluginId,
            url: `http://127.0.0.1:1/${prefix}`,
            version: "1.0.0",
            manifest: { id: pluginId, version: "1.0.0", name: "Workflow fixture" }
        })
        .onConflictDoNothing();
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from workflow_run_node where run_id in (select id from workflow_run where user_id in ${ids})`
        );
        await db.execute(sql`delete from workflow_run where user_id in ${ids}`);
        await db.execute(sql`delete from workflow_trigger where user_id in ${ids}`);
        await db
            .delete(aclGrants)
            .where(sql`${aclGrants.containerId} in (select id from container where owner_id in ${ids})`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id = ${pluginId}`);
    }
    await app?.close();
    await close?.();
});

describe("the catalogue is what is installed", () => {
    it("offers the platform triggers, the operations and the transform presets", async () => {
        const workflowId = await makeWorkflow([], []);
        const response = await app.server.inject({
            method: "GET",
            url: `/api/workflows/${workflowId}/catalogue`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        const templates = response.json().templates as { id: string; kind: string; risk?: string }[];
        const ids = new Set(templates.map((template) => template.id));

        expect(ids).toContain("trigger:manual");
        expect(ids).toContain("trigger:schedule");
        expect(ids).toContain("trigger:container.created");
        expect(ids).toContain("trigger:workflow.finished");
        expect(ids).toContain("operate:create_container");
        expect(ids).toContain("operate:search_containers");
        expect(ids).toContain("transform:today");
        expect(ids).toContain("analyze");
    });

    it("derives an operation's ports from the schemas it already declares", async () => {
        const workflowId = await makeWorkflow([], []);
        const response = await app.server.inject({
            method: "GET",
            url: `/api/workflows/${workflowId}/catalogue`,
            headers: auth(owner.token)
        });
        const create = (response.json().templates as { id: string; inputs: unknown[]; outputs: unknown[] }[]).find(
            (template) => template.id === "operate:create_container"
        )!;
        const inputs = create.inputs as { id: string; type: string; required: boolean }[];
        const outputs = create.outputs as { id: string; type: string }[];

        // `parentId` is a string in the schema and a **container** on the canvas — the one place the
        // property's name decides the port type, so that a mail's subject cannot be wired into it.
        expect(inputs.find((port) => port.id === "parentId")).toMatchObject({ type: "container", required: true });
        expect(inputs.find((port) => port.id === "title")).toMatchObject({ type: "text" });
        expect(outputs.find((port) => port.id === "containerId")).toMatchObject({ type: "container" });
    });
});

describe("the canvas is told where a container may live", () => {
    /**
     * ADR 0037's static check needs the containment rules in the browser, and needs them for types
     * nobody may create — a container node can name a conversation or a mail account, and the rule
     * still has to be answerable about it.
     */
    it("ships every type, with both halves of the containment rule and whether it is offered", async () => {
        const workflowId = await makeWorkflow([], []);
        const response = await app.server.inject({
            method: "GET",
            url: `/api/workflows/${workflowId}/catalogue`,
            headers: auth(owner.token)
        });
        const types = response.json().containerTypes as {
            type: string;
            offered: boolean;
            creatableIn: string[];
            contains: string[];
        }[];

        const directory = types.find((entry) => entry.type === "directory")!;
        expect(directory).toMatchObject({ offered: true, creatableIn: ["directory"], contains: ["*"] });
        // A section is made by writing a heading, never by asking for one — and it is here anyway,
        // because a graph may well name one.
        expect(types.find((entry) => entry.type === "document.section")).toMatchObject({ offered: false });
    });
});

describe("the assistant writes a workflow", () => {
    /**
     * ADR 0057. The measured starting point was that it could not: `create_container` made an empty
     * workflow, `edit_container` answered "A workflow has no editable field called content. It
     * accepts: nothing", and both models left the box empty having designed the right graph in prose.
     *
     * What is asserted here is the door itself — a specification in, a runnable graph out — plus the
     * two things it must refuse and the one thing it must never do.
     */
    const spec = {
        nodes: [
            { id: "mail", step: "trigger:manual" },
            { id: "read", step: "read" },
            {
                id: "summary",
                step: "analyze",
                label: "Summarise it",
                config: {
                    prompt: "Summarise this in one sentence.",
                    schema: { type: "object", properties: { summary: { type: "string" } } }
                }
            },
            { id: "tell", step: "notify" }
        ],
        edges: [
            { from: "mail", fromPort: "container", to: "read", toPort: "container" },
            { from: "read", fromPort: "text", to: "summary", toPort: "text" },
            { from: "summary", fromPort: "summary", to: "tell", toPort: "title" }
        ]
    };

    it("turns a list of steps into a graph that runs, and lays it out", async () => {
        const workflowId = await makeWorkflow([], []);

        const written = await app.server.workflowAuthoring.write(workflowId, spec);

        expect(written.graph.nodes.map((node) => node.id)).toEqual(["mail", "read", "summary", "tell"]);
        // The template's own configuration is under the caller's: `analyze` keeps its model field,
        // and the prompt is the one that was asked for.
        expect(written.graph.nodes.find((node) => node.id === "summary")!.config).toMatchObject({
            prompt: "Summarise this in one sentence.",
            model: ""
        });
        // Nobody gave coordinates, so it is arranged left to right rather than piled on the origin.
        const xs = written.graph.nodes.map((node) => node.x);
        expect(new Set(xs).size).toBeGreaterThan(1);
        expect(written.fatal).toBe(false);

        // And it is in the document, which is what the canvas and the runner read.
        const reread = await app.server.workflows.runner.graphOf(workflowId);
        expect(reread.nodes).toHaveLength(4);
        expect(reread.edges).toHaveLength(3);
        // Written off, and nothing in the call can say otherwise: a graph the assistant may write
        // *and* start is a way round every refusal it would have got itself.
        expect(reread.enabled).toBe(false);
    });

    it("switches a live workflow off when it rewrites it", async () => {
        const workflowId = await makeWorkflow(
            [{ id: "start", kind: "trigger", x: 0, y: 0, config: { trigger: "manual" } }],
            [],
            { enabled: true }
        );
        expect((await app.server.workflows.runner.graphOf(workflowId)).enabled).toBe(true);

        const written = await app.server.workflowAuthoring.write(workflowId, {
            nodes: [{ id: "start", step: "trigger:manual" }],
            edges: []
        });

        // What somebody switched on was the graph that was there a moment ago. Leaving it on would
        // carry their acceptance of that one over to this one, which nobody agreed to.
        expect(written.wasEnabled).toBe(true);
        expect((await app.server.workflows.runner.graphOf(workflowId)).enabled).toBe(false);
    });

    it("replaces what was there rather than adding to it", async () => {
        const workflowId = await makeWorkflow([], []);
        await app.server.workflowAuthoring.write(workflowId, spec);

        await app.server.workflowAuthoring.write(workflowId, {
            nodes: [{ id: "only", step: "trigger:manual" }],
            edges: []
        });

        const reread = await app.server.workflows.runner.graphOf(workflowId);
        expect(reread.nodes.map((node) => node.id)).toEqual(["only"]);
        expect(reread.edges).toEqual([]);
    });

    it("says what is still missing instead of refusing to write it", async () => {
        const workflowId = await makeWorkflow([], []);

        // An `analyze` with no prompt is a normal state for a graph somebody is halfway through, and
        // the same sentence the canvas draws under the box comes back to whoever wrote it.
        const written = await app.server.workflowAuthoring.write(workflowId, {
            nodes: [{ id: "think", step: "analyze" }],
            edges: []
        });

        expect(written.problems.length).toBeGreaterThan(0);
        expect(written.problems.map((problem) => problem.message).join(" ")).toMatch(
            /nothing is wired to it.*nothing starts this workflow/is
        );
        expect((await app.server.workflows.runner.graphOf(workflowId)).nodes).toHaveLength(1);
    });

    it("refuses a step that does not exist, and names the nearest ones", async () => {
        const workflowId = await makeWorkflow([], []);

        await expect(
            app.server.workflowAuthoring.write(workflowId, {
                nodes: [{ id: "x", step: "operate:send_mail" }],
                edges: []
            })
        ).rejects.toThrow(/no step called "operate:send_mail"/);
    });

    it("refuses a wire to a step that is not in the graph", async () => {
        const workflowId = await makeWorkflow([], []);

        await expect(
            app.server.workflowAuthoring.write(workflowId, {
                nodes: [{ id: "one", step: "trigger:manual" }],
                edges: [{ from: "one", fromPort: "done", to: "two", toPort: "after" }]
            })
        ).rejects.toThrow(/"two", which is not one of the steps/);
    });
});

describe("mail arrives, and is filed in the day's document", () => {
    /**
     * The graph, left to right:
     *
     * ```
     * trigger(mail.received) ──text──▶ analyze ──summary──┐
     *          └──────────────────────▶ transform(today) ─┼─▶ search ─▶ branch ─┬─ yes ─▶ (found id) ─┐
     *                                                     └───────────────────────── no ─▶ create ────┼─▶ edit(append)
     * ```
     *
     * Two things about it are worth saying out loud. The **branch carries its value**, which is what
     * lets the "found" arm deliver a container id to the same input the "created" arm delivers one to
     * — see the deviation noted in `workflow-nodes.ts`. And the two arms **rejoin at one port**, which
     * only works because a port takes the first wire whose source actually ran.
     */
    let workflowId: string;
    let today: string;

    const ids = {
        trigger: "n-trigger",
        analyze: "n-analyze",
        day: "n-day",
        title: "n-title",
        search: "n-search",
        firstHit: "n-first",
        branch: "n-branch",
        create: "n-create",
        append: "n-append"
    };

    beforeAll(async () => {
        today = new Date().toISOString().slice(0, 10);
        workflowId = await makeWorkflow(
            [
                node(ids.trigger, "trigger", { trigger: "mail.received" }, 0),
                node(
                    ids.analyze,
                    "analyze",
                    {
                        prompt: "Summarise this mail in one line.",
                        schema: { type: "object", properties: { summary: { type: "string" } } }
                    },
                    1
                ),
                // The date the mail arrived, not today's — which is the difference between a graph
                // that files correctly and one that is only correct when it runs immediately.
                node(
                    ids.day,
                    "transform",
                    { preset: "dateOf", expression: 'format(a, "YYYY-MM-DD")', inputs: ["a"] },
                    1
                ),
                node(
                    ids.search,
                    "operate",
                    { operation: "search_containers", bindings: { type: ["document"], container: rootId, limit: 5 } },
                    2
                ),
                node(ids.firstHit, "transform", { expression: "first(a).containerId", inputs: ["a"] }, 3),
                node(ids.branch, "branch", { condition: "value" }, 4),
                node(
                    ids.create,
                    "operate",
                    { operation: "create_container", bindings: { parentId: rootId, type: "document" } },
                    5
                ),
                node(ids.append, "operate", { operation: "edit_container" }, 6),
                node(ids.title, "transform", { preset: "fields", expression: 'record("append", b)', inputs: ["b"] }, 2)
            ],
            [
                { from: ids.trigger, fromPort: "text", to: ids.analyze, toPort: "text" },
                { from: ids.trigger, fromPort: "receivedAt", to: ids.day, toPort: "a" },
                { from: ids.day, fromPort: "value", to: ids.search, toPort: "q" },
                { from: ids.day, fromPort: "value", to: ids.create, toPort: "title" },
                { from: ids.search, fromPort: "hits", to: ids.firstHit, toPort: "a" },
                { from: ids.firstHit, fromPort: "value", to: ids.branch, toPort: "value" },
                // Both arms land on the same input. Exactly one of them ever carries a value.
                { from: ids.branch, fromPort: "then", to: ids.append, toPort: "containerId" },
                { from: ids.create, fromPort: "containerId", to: ids.append, toPort: "containerId" },
                { from: ids.branch, fromPort: "else", to: ids.create, toPort: "after" },
                { from: ids.analyze, fromPort: "summary", to: ids.title, toPort: "b" },
                { from: ids.title, fromPort: "value", to: ids.append, toPort: "fields" }
            ],
            { enabled: true, title: "File mail into the day's note" }
        );
    });

    it("creates the day's document the first time and writes the summary into it", async () => {
        const outcome = await run(workflowId, {
            from: "billing@example.test",
            subject: "Invoice 42",
            text: "Invoice 42 is due on Friday.\nPlease pay it.",
            receivedAt: `${today}T09:15:00.000Z`
        });

        expect(outcome.error).toBeNull();
        expect(outcome.state).toBe("done");

        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));
        // The mock fills a string field with the first line of what it was given, so this is the
        // mail's own text having travelled trigger → analyze → transform → edit.
        expect(byId.get(ids.analyze)?.outputs.summary).toBe("Invoice 42 is due on Friday.");
        expect(byId.get(ids.day)?.outputs.value).toBe(today);

        // Nothing was found, so the "yes" arm is *skipped* rather than run with an empty value.
        expect(byId.get(ids.create)?.state).toBe("done");
        expect(byId.get(ids.append)?.state).toBe("done");

        const created = String(byId.get(ids.create)?.outputs.containerId ?? "");
        expect(created).not.toBe("");
        const document = await containers.get(owner.id, created);
        expect(document.title).toBe(today);
        expect(document.type).toBe("document");

        const text = await app.server.textProjection.project(owner.id, created);
        expect(text.text).toContain("Invoice 42 is due on Friday.");
    });

    it("finds the document the second time instead of making another", async () => {
        const outcome = await run(workflowId, {
            from: "someone@example.test",
            subject: "Standup",
            text: "Standup moved to ten.\nSee you there.",
            receivedAt: `${today}T11:00:00.000Z`
        });

        expect(outcome.state).toBe("done");
        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));

        // The branch went the other way, so the create node is on the dead arm and must be recorded
        // as skipped — not merely absent, which is what a history that omitted it would look like.
        expect(byId.get(ids.branch)?.summary).toBe("yes");
        expect(byId.get(ids.create)?.state).toBe("skipped");
        expect(byId.get(ids.append)?.state).toBe("done");

        const documents = await containers.children(owner.id, rootId, { limit: 100, includeDeleted: false });
        expect(documents.items.filter((child) => child.title === today && child.type === "document")).toHaveLength(1);
    });
});

describe("subscriptions are derived from the graph", () => {
    it("writes a row only while the workflow is on", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "mail.received" })], [], {
            enabled: false
        });
        const off = await db
            .select()
            .from(workflowTriggers)
            .where(sql`workflow_id = ${workflowId}`);
        expect(off).toHaveLength(0);

        await switchAs(workflowId, owner.id, true);
        await app.server.workflows.onSettled(workflowId, "content");
        const on = await db
            .select()
            .from(workflowTriggers)
            .where(sql`workflow_id = ${workflowId}`);
        expect(on).toHaveLength(1);
        expect(on[0]!.triggerId).toBe("mail.received");
        expect(on[0]!.userId).toBe(owner.id);

        // And off again: the switch and deleting the node mean the same thing to delivery.
        await app.server.crdtService.mutate(workflowId, "content", (doc) => setEnabled(doc, false));
        await app.server.workflows.onSettled(workflowId, "content");
        expect(
            await db
                .select()
                .from(workflowTriggers)
                .where(sql`workflow_id = ${workflowId}`)
        ).toHaveLength(0);
    });

    it("gives a schedule a due time and leaves it alone across an unrelated edit", async () => {
        const workflowId = await makeWorkflow(
            [node("t", "trigger", { trigger: "schedule", config: { every: "day", at: "09:00" } })],
            [],
            { enabled: true }
        );
        const [first] = await db
            .select()
            .from(workflowTriggers)
            .where(sql`workflow_id = ${workflowId}`);
        expect(first?.dueAt).toBeInstanceOf(Date);

        // A second settle with the same configuration must not push the next run away. Getting this
        // wrong means a graph somebody is editing never fires at all.
        await app.server.workflows.onSettled(workflowId, "content");
        const [second] = await db
            .select()
            .from(workflowTriggers)
            .where(sql`workflow_id = ${workflowId}`);
        expect(second?.dueAt?.getTime()).toBe(first?.dueAt?.getTime());
    });
});

describe("a plugin may only fire its own triggers", () => {
    it("refuses a trigger the platform raises", async () => {
        const { token } = await app.server.pluginRegistry.issueServiceToken(pluginId);
        const response = await app.server.inject({
            method: "POST",
            url: "/api/plugin/triggers",
            headers: { authorization: `Bearer ${token}` },
            payload: { triggerId: "container.created", userId: owner.id, payload: {} }
        });
        expect(response.statusCode).toBe(403);
    });
});

describe("a run can stop on a person and carry on afterwards", () => {
    /**
     * The `ask` node, and the half of parking that is easy to leave broken: **resuming**.
     *
     * A run that parks writes what it has to a row and lets go of its worker, so carrying on is not
     * "the promise resolves" — it is a different pass over the same graph, reading its outputs back
     * out of the database and finding the answer waiting for it. Nothing else in the suite exercises
     * that path, and a workflow that could stop and never start again would look exactly like one
     * that worked.
     */
    async function askGraph(): Promise<string> {
        return makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }, 0),
                node("q", "ask", { question: "Shall I?" }, 1),
                node("yes", "transform", { expression: '"went yes"', inputs: ["a"] }, 2),
                node("no", "transform", { expression: '"went no"', inputs: ["a"] }, 2)
            ],
            [
                { from: "t", fromPort: "time", to: "q", toPort: "value" },
                { from: "q", fromPort: "then", to: "yes", toPort: "a" },
                { from: "q", fromPort: "else", to: "no", toPort: "a" }
            ],
            { title: "Ask me" }
        );
    }

    async function park(workflowId: string): Promise<{ runId: string; requestId: string }> {
        const started = await app.server.inject({
            method: "POST",
            url: `/api/workflows/${workflowId}/runs`,
            headers: auth(owner.token),
            payload: {}
        });
        const runId = started.json().runId as string;
        await app.server.jobs.idle();

        const outcome = await readRun(workflowId, runId);
        expect(outcome.state).toBe("awaiting");
        expect(outcome.nodes.find((entry) => entry.nodeId === "q")?.summary).toBe("Shall I?");

        const request = (await app.server.approvals.outstanding(owner.id)).find(
            (candidate) => candidate.tool === "workflow.ask"
        );
        expect(request, "the question has to be addressed to the person, not to a chat").toBeTruthy();
        expect(request!.chatId).toBeNull();
        return { runId, requestId: request!.id };
    }

    it("takes the yes arm when the answer is yes, and skips the other", async () => {
        const workflowId = await askGraph();
        const { runId, requestId } = await park(workflowId);

        await app.server.approvals.answer(owner.id, requestId, "approve");

        const outcome = await settle(workflowId, runId);
        expect(outcome.state).toBe("done");
        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));
        expect(byId.get("yes")?.state).toBe("done");
        expect(byId.get("yes")?.outputs.value).toBe("went yes");
        expect(byId.get("no")?.state).toBe("skipped");
    });

    it("takes the other arm when the answer is no", async () => {
        const workflowId = await askGraph();
        const { runId, requestId } = await park(workflowId);

        await app.server.approvals.answer(owner.id, requestId, "reject");

        const outcome = await settle(workflowId, runId);
        expect(outcome.state).toBe("done");
        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));
        expect(byId.get("no")?.outputs.value).toBe("went no");
        expect(byId.get("yes")?.state).toBe("skipped");
    });
});

describe("a schedule fires with no browser open", () => {
    it("works out when it is next due, in local time", () => {
        // Local, not UTC, and this is the same decision `format` makes: "every day at nine" means
        // nine where the person is, and an instance in UTC firing an hour out is a bug somebody would
        // have to read the source to understand.
        const monday = new Date(2026, 7, 17, 8, 0, 0);

        const daily = nextDue({ every: "day", at: "09:00" }, monday);
        expect(daily.getHours()).toBe(9);
        expect(daily.getDate()).toBe(17);

        // Past today's time, so it rolls to tomorrow rather than firing immediately for ever.
        const passed = nextDue({ every: "day", at: "07:00" }, monday);
        expect(passed.getDate()).toBe(18);

        const hourly = nextDue({ every: "hour" }, monday);
        expect(hourly.getHours()).toBe(9);
        expect(hourly.getMinutes()).toBe(0);

        const weekly = nextDue({ every: "week", at: "09:00", weekday: "wed" }, monday);
        expect(weekly.getDay()).toBe(3);
    });

    it("starts the run and moves the next one on, even when the graph fails", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "schedule", config: { every: "day", at: "09:00" } }),
                // Deliberately broken: the point is that a failing graph still gets rescheduled.
                node("v", "transform", { expression: "notAFunction(1)", inputs: [] })
            ],
            [{ from: "t", fromPort: "done", to: "v", toPort: "after" }],
            { enabled: true, title: "A daily thing" }
        );

        // Make it due. The sweeper's query is "a schedule whose `dueAt` has passed".
        await db
            .update(workflowTriggers)
            .set({ dueAt: new Date(Date.now() - 60_000) })
            .where(sql`workflow_id = ${workflowId}`);

        // Only this workflow's schedules: `tick` fires every due schedule in the database, and the
        // database is shared with whoever is using the dev instance.
        const fired = await app.server.workflows.subscriptions.fireDue([workflowId]);
        expect(fired).toBe(1);
        await app.server.jobs.idle();

        const runs = await db
            .select()
            .from(workflowRuns)
            .where(sql`workflow_id = ${workflowId}`);
        expect(runs).toHaveLength(1);
        expect(runs[0]!.trigger.id).toBe("schedule");

        // The next time is written **before** the run starts, so a graph that throws is due again
        // tomorrow rather than retrying in a loop for the rest of the day.
        const [subscription] = await db
            .select()
            .from(workflowTriggers)
            .where(sql`workflow_id = ${workflowId}`);
        expect(subscription?.dueAt?.getTime()).toBeGreaterThan(Date.now());

        // And a second tick with nothing due starts nothing.
        expect(await app.server.workflows.subscriptions.fireDue([workflowId])).toBe(0);
        await app.server.jobs.idle();
        expect(
            await db
                .select()
                .from(workflowRuns)
                .where(sql`workflow_id = ${workflowId}`)
        ).toHaveLength(1);
    });
});

describe("a plugin's trigger starts the workflows that asked for it", () => {
    /** Runs of one workflow. The count `deliver` returns is instance-wide; this file has other graphs. */
    async function runsOf(workflowId: string) {
        return db
            .select()
            .from(workflowRuns)
            .where(sql`workflow_id = ${workflowId}`);
    }

    it("matches the filters, hands the payload to the trigger node, and deduplicates", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "mail.received", config: { subject: "invoice" } }, 0),
                node("v", "transform", { expression: 'concat(a, " from ", b)', inputs: ["a", "b"] }, 1)
            ],
            [
                { from: "t", fromPort: "subject", to: "v", toPort: "a" },
                { from: "t", fromPort: "from", to: "v", toPort: "b" }
            ],
            { enabled: true, title: "Watch for invoices" }
        );

        const container = await containers.create(owner.id, {
            type: "document",
            parentId: rootId,
            title: `${prefix}-a-mail`
        });

        // A mail that does not match the filter leaves this graph alone.
        await app.server.workflows.subscriptions.deliver({
            triggerId: "mail.received",
            userId: owner.id,
            containerId: container.id,
            payload: { subject: "Lunch?", from: "friend@example.test" }
        });
        await app.server.jobs.idle();
        expect(await runsOf(workflowId)).toHaveLength(0);

        // One that does starts it — and the same occurrence reported again starts nothing, which is
        // what stops a mirror's reconnect from running the graph over every mail a second time.
        const occurrence = {
            triggerId: "mail.received",
            userId: owner.id,
            containerId: container.id,
            payload: { subject: "Invoice 42 attached", from: "billing@example.test" },
            dedupeKey: `${prefix}-message-42`
        };
        await app.server.workflows.subscriptions.deliver(occurrence);
        await app.server.workflows.subscriptions.deliver(occurrence);
        await app.server.jobs.idle();

        const runs = await runsOf(workflowId);
        expect(runs).toHaveLength(1);
        expect(runs[0]!.state).toBe("done");

        const nodes = await db
            .select()
            .from(workflowRunNodes)
            .where(sql`run_id = ${runs[0]!.id}`);
        // The payload reached the ports the manifest's `payloadSchema` declared, which is the whole
        // of what declaring one buys a graph.
        expect(nodes.find((entry) => entry.nodeId === "v")?.outputs.value).toBe(
            "Invoice 42 attached from billing@example.test"
        );
    });

    it("tells a workflow nothing about a container its owner cannot read", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "mail.received" })], [], {
            enabled: true
        });
        const theirs = await containers.create(stranger.id, {
            type: "document",
            parentId: (await containers.ensureUserRoot(stranger.id)).id,
            title: `${prefix}-not-yours`
        });

        // Delivered *for the owner*, naming a container the owner cannot see. The ACL is the guard,
        // not the plugin's honesty about whose mail it is.
        await app.server.workflows.subscriptions.deliver({
            triggerId: "mail.received",
            userId: owner.id,
            containerId: theirs.id,
            payload: { subject: "anything" },
            dedupeKey: `${prefix}-not-yours`
        });
        await app.server.jobs.idle();
        expect(await runsOf(workflowId)).toHaveLength(0);
    });
    it("does not run a workflow that is in the trash, and runs it again once restored", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "mail.received" })], [], {
            enabled: true
        });
        const mail = await containers.create(owner.id, {
            type: "document",
            parentId: rootId,
            title: `${prefix}-trashed-workflow-mail`
        });
        const deliver = (key: string) =>
            app.server.workflows.subscriptions.deliver({
                triggerId: "mail.received",
                userId: owner.id,
                containerId: mail.id,
                payload: { subject: "anything" },
                dedupeKey: `${prefix}-${key}`
            });

        // Trashing changes no graph, so the subscription rows are still there: delivery must ask.
        await containers.remove(owner.id, workflowId);
        await deliver("while-trashed");
        await app.server.jobs.idle();
        expect(await runsOf(workflowId)).toHaveLength(0);

        // Restoring must subscribe it again even if its graph was synced while it was trashed, which
        // is what happens here: the graph is still settling from `makeWorkflow` when it is trashed.
        await containers.restore(owner.id, workflowId);
        // The change event is handled behind the request, as every container trigger is.
        for (let tries = 0; tries < 50; tries += 1) {
            const [row] = await db.execute<{ count: string }>(
                sql`select count(*) from workflow_trigger where workflow_id = ${workflowId}`
            );
            if (Number(row?.count) > 0) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await deliver("after-restore");
        await app.server.jobs.idle();
        expect(await runsOf(workflowId)).toHaveLength(1);
    });
});

describe("a model step that cannot answer still leaves a way through (ADR 0149)", () => {
    /**
     * The production graph, in small: a model decides whether something is worth a notification, a
     * branch drops the ones it says to skip — and the notification's `after` is also wired to the
     * model's `failed` port, so a model that is down costs the classification and not the notification.
     *
     * The provider is the app's own, with `stream` scripted for one test at a time; the runner's limits
     * are shortened so that three attempts take milliseconds.
     */
    let calls = 0;
    let restore: () => void = () => undefined;

    /** Each call takes the next entry: an error to throw, or `"answer"` for the mock's real answer. */
    function script(steps: (Error | "answer")[]): void {
        const provider = app.server.llmProvider;
        const runner = app.server.workflows.runner;
        const stream = provider.stream.bind(provider);
        const limits = runner.modelLimits;
        calls = 0;
        provider.stream = (request) => {
            const step = steps[Math.min(calls, steps.length - 1)]!;
            calls += 1;
            if (step === "answer") {
                return stream(request);
            }
            return (async function* () {
                yield* [];
                throw step;
            })();
        };
        runner.modelLimits = { firstOutputMs: 2000, stallMs: 2000, attemptMs: 5000, retryDelaysMs: [1, 1] };
        restore = () => {
            provider.stream = stream;
            runner.modelLimits = limits;
        };
    }

    afterEach(() => restore());

    function notifyUnlessSkipped(title: string, options: { catchFailure: boolean }) {
        return makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node(
                    "a",
                    "analyze",
                    {
                        prompt: "Answer SKIP if this is spam; otherwise summarise it.",
                        schema: { type: "object", properties: { summary: { type: "string" } } },
                        bindings: { text: "Rio de Janeiro - Brazil conference, call for papers" }
                    },
                    1
                ),
                node("b", "branch", { condition: 'value == "SKIP"' }, 2),
                node("n", "notify", { bindings: { title } }, 3)
            ],
            [
                { from: "t", fromPort: "done", to: "a", toPort: "after" },
                { from: "a", fromPort: "summary", to: "b", toPort: "value" },
                { from: "b", fromPort: "else", to: "n", toPort: "after" },
                ...(options.catchFailure ? [{ from: "a", fromPort: "failed", to: "n", toPort: "after" }] : [])
            ]
        );
    }

    const notified = async (title: string) =>
        db
            .select()
            .from(notifications)
            .where(sql`user_id = ${owner.id} and title = ${title}`);

    it("asks three times, then notifies down the failure wire and finishes", async () => {
        const title = `${prefix}-model-down`;
        const workflowId = await notifyUnlessSkipped(title, { catchFailure: true });
        script([new ProviderError("LiteLLM answered 503: upstream command exited prematurely", 503)]);

        const outcome = await run(workflowId);
        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry as typeof entry & { error: string }]));

        expect(calls).toBe(3);
        expect(byId.get("a")?.state).toBe("error");
        expect(byId.get("a")?.error).toMatch(/^Tried 3 times\. The last time: LiteLLM answered 503/);
        expect(byId.get("a")?.outputs.failed).toMatch(/503/);
        // The branch had nothing to decide on, so it is skipped — and the notification is not.
        expect(byId.get("b")?.state).toBe("skipped");
        expect(byId.get("n")?.state).toBe("done");
        expect(outcome.state).toBe("done");
        expect(await notified(title)).toHaveLength(1);
    });

    it("answers on a later try and says so, taking the ordinary path", async () => {
        const title = `${prefix}-model-slow`;
        const workflowId = await notifyUnlessSkipped(title, { catchFailure: true });
        script([new TypeError("fetch failed"), "answer"]);

        const outcome = await run(workflowId);
        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));

        expect(calls).toBe(2);
        expect(byId.get("a")?.state).toBe("done");
        expect(byId.get("a")?.summary).toMatch(/\(try 2\)$/);
        expect(byId.get("a")?.outputs.failed).toBeUndefined();
        expect(byId.get("b")?.summary).toBe("no");
        expect(byId.get("n")?.state).toBe("done");
        expect(outcome.state).toBe("done");
        expect(await notified(title)).toHaveLength(1);
    });

    it("does not ask again when the request was refused, and ends the run when nothing is wired", async () => {
        const title = `${prefix}-model-refused`;
        const workflowId = await notifyUnlessSkipped(title, { catchFailure: false });
        script([new ProviderError("LiteLLM answered 400: model not found", 400)]);

        const outcome = await run(workflowId);

        expect(calls).toBe(1);
        expect(outcome.state).toBe("error");
        expect(outcome.error).toMatch(/^LiteLLM answered 400/);
        expect(await notified(title)).toHaveLength(0);
    });
});

describe("a notify step decides how its notification looks", () => {
    /**
     * ADR 0053. The icon and the colour are **input ports**, so the two things worth proving are that
     * a value fixed on the node reaches the stored row, and that a value a wire computed reaches it
     * the same way — that is the whole reason they are ports rather than configuration.
     */
    it("stores the glyph and the palette colour it was given", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("n", "notify", {
                    bindings: { title: `${prefix}-styled`, icon: "triangle-alert", color: "amber" }
                })
            ],
            [{ from: "t", fromPort: "done", to: "n", toPort: "after" }]
        );
        expect((await run(workflowId)).state).toBe("done");

        const [stored] = await db
            .select()
            .from(notifications)
            .where(sql`user_id = ${owner.id} and title = ${`${prefix}-styled`}`);
        expect(stored).toMatchObject({ icon: "triangle-alert", color: "amber", kind: "workflow.notify" });
    });

    it("takes a colour a step worked out, and ignores one that is not a colour", async () => {
        // Two notify nodes off one trigger: a transform hands the first a real palette name and the
        // second something that is not one. A misspelt colour must cost the colour and nothing else —
        // losing the notification would hide the very thing somebody asked to be told about.
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("good", "transform", { expression: '"red"', inputs: [] }),
                node("bad", "transform", { expression: '"grean"', inputs: [] }),
                node("first", "notify", { bindings: { title: `${prefix}-wired` } }),
                node("second", "notify", { bindings: { title: `${prefix}-misspelt` } })
            ],
            [
                { from: "t", fromPort: "done", to: "good", toPort: "after" },
                { from: "t", fromPort: "done", to: "bad", toPort: "after" },
                { from: "good", fromPort: "value", to: "first", toPort: "color" },
                { from: "bad", fromPort: "value", to: "second", toPort: "color" }
            ]
        );
        expect((await run(workflowId)).state).toBe("done");

        const stored = await db
            .select()
            .from(notifications)
            .where(sql`user_id = ${owner.id} and title in (${`${prefix}-wired`}, ${`${prefix}-misspelt`})`);
        expect(stored.find((row) => row.title === `${prefix}-wired`)?.color).toBe("red");
        const misspelt = stored.find((row) => row.title === `${prefix}-misspelt`);
        expect(misspelt, "a colour nobody can draw is not a reason to lose the notification").toBeDefined();
        expect(misspelt?.color).toBeNull();
    });
});

describe("a notify step decides whether opening its container reads it", () => {
    it("carries the choice to the centre, and only for a notification about something", async () => {
        const about = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-about`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("c", "container", { container: about.id }),
                node("about", "notify", { bindings: { title: `${prefix}-opened` }, readWhenOpened: true }),
                node("nothing", "notify", { bindings: { title: `${prefix}-nowhere` }, readWhenOpened: true }),
                node("plain", "notify", { bindings: { title: `${prefix}-plain` } })
            ],
            [
                { from: "t", fromPort: "done", to: "about", toPort: "after" },
                { from: "c", fromPort: "container", to: "about", toPort: "container" },
                { from: "t", fromPort: "done", to: "nothing", toPort: "after" },
                { from: "c", fromPort: "container", to: "plain", toPort: "container" },
                { from: "t", fromPort: "done", to: "plain", toPort: "after" }
            ]
        );
        expect((await run(workflowId)).state).toBe("done");

        // Through the route, whose response schema is where a new field goes missing.
        const token = await login(owner);
        const listed = await app.server.inject({
            method: "GET",
            url: "/api/notifications?limit=50",
            headers: { authorization: `Bearer ${token}` }
        });
        expect(listed.statusCode).toBe(200);
        const items = (listed.json() as { items: { title: string; readWhenOpened?: boolean }[] }).items;
        const flag = (title: string) => items.find((item) => item.title === title)?.readWhenOpened;
        expect(flag(`${prefix}-opened`)).toBe(true);
        expect(flag(`${prefix}-nowhere`)).toBe(false);
        expect(flag(`${prefix}-plain`)).toBe(false);
    });
});

describe("a run acts as the person who started it (ADR 0112)", () => {
    /**
     * The attack this exists for. A workflow shared at `edit` used to run as its owner, and editing
     * the graph needs only `edit` too — so whoever it was shared with could point a node at any of
     * the owner's containers, press Run, and read the answer out of the run history.
     */
    it("runs with the starter's permissions, not the owner's", async () => {
        const secret = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-nobody-elses`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }, 0),
                node("c", "container", { container: secret.id }, 1),
                node("r", "read", {}, 2)
            ],
            [
                { from: "c", fromPort: "container", to: "r", toPort: "container" },
                { from: "t", fromPort: "time", to: "r", toPort: "after" }
            ]
        );
        await app.server.aclService.replaceGrants(workflowId, owner.id, [
            { subjectType: "user", subjectId: stranger.id, level: "edit" }
        ]);

        // The owner reads their own folder, as before.
        const asOwner = await run(workflowId);
        expect(asOwner.nodes.find((entry) => entry.nodeId === "r")?.state).toBe("done");

        // The collaborator may start it — and the run is theirs, so the folder is out of reach.
        const started = await app.server.inject({
            method: "POST",
            url: `/api/workflows/${workflowId}/runs`,
            headers: auth(stranger.token),
            payload: {}
        });
        expect(started.statusCode).toBe(202);
        const runId = started.json().runId as string;
        await app.server.jobs.idle();

        const [row] = await db
            .select({ userId: workflowRuns.userId })
            .from(workflowRuns)
            .where(sql`id = ${runId}`);
        expect(row?.userId).toBe(stranger.id);

        const outcome = await app.server.inject({
            method: "GET",
            url: `/api/workflows/${workflowId}/runs/${runId}`,
            headers: auth(stranger.token)
        });
        expect(outcome.statusCode).toBe(200);
        const nodes = outcome.json().nodes as { nodeId: string; state: string }[];
        expect(nodes.find((entry) => entry.nodeId === "r")?.state).not.toBe("done");
        // Not the title either: a refusal must not name what it refused.
        expect(JSON.stringify(outcome.json())).not.toContain("nobody-elses");
    });

    it("refuses to be started by somebody who may only view it", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "manual" })], []);
        const response = await app.server.inject({
            method: "POST",
            url: `/api/workflows/${workflowId}/runs`,
            headers: auth(stranger.token),
            payload: {}
        });
        // 403 or 404 — the guard may decline to admit the container exists. Either is a refusal.
        expect([403, 404]).toContain(response.statusCode);
        expect(
            await db
                .select()
                .from(workflowRuns)
                .where(sql`workflow_id = ${workflowId}`)
        ).toHaveLength(0);
    });
});

/**
 * A triggered run acts as the person who turned the workflow on (ADR 0112, security review 2026-12-14
 * H5). It acted as the owner, and a container takes its parent's owner, so `edit` on any folder was
 * enough to make a workflow there, turn it on and have it run with everything the folder's owner can
 * reach.
 */
describe("a triggered run acts as whoever turned the workflow on", () => {
    /** A folder of the owner's that the stranger may edit, and a workflow the stranger makes in it. */
    async function grantedWorkflow(nodes: WorkflowNode[]): Promise<{ folderId: string; workflowId: string }> {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-shared`
        });
        await app.server.aclService.replaceGrants(folder.id, owner.id, [
            { subjectType: "user", subjectId: stranger.id, level: "edit" }
        ]);
        const workflow = await containers.create(stranger.id, {
            type: "workflow",
            parentId: folder.id,
            title: "Theirs"
        });
        await app.server.crdtService.mutate(workflow.id, "content", (doc) => {
            for (const entry of nodes) {
                putNode(doc, entry);
            }
        });
        return { folderId: folder.id, workflowId: workflow.id };
    }

    async function subscribers(workflowId: string): Promise<string[]> {
        const rows = await db.select().from(workflowTriggers).where(eq(workflowTriggers.workflowId, workflowId));
        return rows.map((row) => row.userId);
    }

    const deliver = (userId: string, containerId: string, key: string) =>
        app.server.workflows.subscriptions.deliver({
            triggerId: "mail.received",
            userId,
            containerId,
            payload: { subject: "anything" },
            dedupeKey: `${prefix}-${key}`
        });

    async function runsOf(workflowId: string) {
        await app.server.jobs.idle();
        return db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, workflowId));
    }

    it("runs a grantee's workflow in the owner's folder as the grantee, and never as the owner", async () => {
        const { folderId, workflowId } = await grantedWorkflow([node("t", "trigger", { trigger: "mail.received" })]);
        expect((await containers.get(owner.id, workflowId)).ownerId).toBe(owner.id);

        await switchAs(workflowId, stranger.id, true);
        await app.server.workflows.onSettled(workflowId, "content");
        expect(await subscribers(workflowId)).toEqual([stranger.id]);

        // The owner's mail is not the grantee's to hear; the grantee's own is.
        const ownersMail = await containers.create(owner.id, { type: "document", parentId: rootId, title: "o" });
        await deliver(owner.id, ownersMail.id, "owners-mail");
        expect(await runsOf(workflowId)).toHaveLength(0);
        const theirMail = await containers.create(owner.id, { type: "document", parentId: folderId, title: "s" });
        await deliver(stranger.id, theirMail.id, "their-mail");
        const runs = await runsOf(workflowId);
        expect(runs.map((row) => row.userId)).toEqual([stranger.id]);

        // The owner turning it on afresh runs it as the owner: that was the owner's own act.
        await switchAs(workflowId, owner.id, false);
        await switchAs(workflowId, owner.id, true);
        await app.server.workflows.onSettled(workflowId, "content");
        expect(await subscribers(workflowId)).toEqual([owner.id]);
    });

    it("subscribes to nothing when no person turned it on", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "mail.received" })], []);
        // The server's own write — what a plugin service, a copy or an import is — records nobody.
        await app.server.crdtService.mutate(workflowId, "content", (doc) => setEnabled(doc, true));
        await app.server.workflows.onSettled(workflowId, "content");
        expect(await app.server.workflows.enablers.of(workflowId)).toBeUndefined();
        expect(await subscribers(workflowId)).toEqual([]);
    });

    it("stops when its enabler loses edit, without waiting for the graph to change", async () => {
        const { folderId, workflowId } = await grantedWorkflow([node("t", "trigger", { trigger: "mail.received" })]);
        await switchAs(workflowId, stranger.id, true);
        await app.server.workflows.onSettled(workflowId, "content");
        const mail = await containers.create(owner.id, { type: "document", parentId: folderId, title: "m" });

        await app.server.aclService.replaceGrants(folderId, owner.id, [
            { subjectType: "user", subjectId: stranger.id, level: "view" }
        ]);
        // The row is still there — a revoke changes no graph — and delivery asks again.
        expect(await subscribers(workflowId)).toEqual([stranger.id]);
        await deliver(stranger.id, mail.id, "after-revoke");
        expect(await runsOf(workflowId)).toHaveLength(0);
        // And the next settle drops it, rather than handing it to the owner.
        await app.server.workflows.onSettled(workflowId, "content");
        expect(await subscribers(workflowId)).toEqual([]);
    });

    it("stops when its enabler's account is disabled", async () => {
        const gone = { id: uuidv7(), email: `${prefix}-disabled@example.test` };
        await createUser(gone);
        const theirRoot = (await containers.ensureUserRoot(gone.id)).id;
        const workflow = await containers.create(gone.id, { type: "workflow", parentId: theirRoot, title: "Mine" });
        await app.server.crdtService.mutate(workflow.id, "content", (doc) =>
            putNode(doc, node("t", "trigger", { trigger: "mail.received" }))
        );
        await switchAs(workflow.id, gone.id, true);
        await app.server.workflows.onSettled(workflow.id, "content");
        expect(await subscribers(workflow.id)).toEqual([gone.id]);
        const mail = await containers.create(gone.id, { type: "document", parentId: theirRoot, title: "m" });

        await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, gone.id));
        await deliver(gone.id, mail.id, "disabled");
        expect(await runsOf(workflow.id)).toHaveLength(0);
    });

    it("copies a workflow switched off, with nobody to run it as (M12)", async () => {
        const workflowId = await makeWorkflow([node("t", "trigger", { trigger: "mail.received" })], [], {
            enabled: true
        });
        const copy = await containers.copy(owner.id, workflowId, { parentId: rootId });
        await app.server.workflows.onSettled(copy.id, "content");
        expect((await app.server.workflows.runner.graphOf(copy.id)).enabled).toBe(false);
        expect(await app.server.workflows.enablers.of(copy.id)).toBeUndefined();
        expect(await subscribers(copy.id)).toEqual([]);
        // The source is untouched.
        expect(await subscribers(workflowId)).toEqual([owner.id]);
    });

    it("shows what a run read only to the person it acted as", async () => {
        const secret = await containers.create(owner.id, {
            type: "document",
            parentId: rootId,
            title: `${prefix}-diary`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }, 0),
                node("c", "container", { container: secret.id }, 1),
                node("r", "read", {}, 2)
            ],
            [
                { from: "c", fromPort: "container", to: "r", toPort: "container" },
                { from: "t", fromPort: "time", to: "r", toPort: "after" }
            ]
        );
        const ran = await run(workflowId, { note: "private" });
        expect(ran.nodes.find((entry) => entry.nodeId === "r")?.outputs.title).toBe(`${prefix}-diary`);

        await app.server.aclService.replaceGrants(workflowId, owner.id, [
            { subjectType: "user", subjectId: stranger.id, level: "view" }
        ]);
        for (const url of [`/api/workflows/${workflowId}/runs`, `/api/workflows/${workflowId}/runs/${ran.id}`]) {
            const response = await app.server.inject({ method: "GET", url, headers: auth(stranger.token) });
            expect(response.statusCode).toBe(200);
            const body = JSON.stringify(response.json());
            // That it ran and how each step ended, and nothing it read or was handed.
            expect(body).toContain('"state":"done"');
            expect(body).not.toContain("diary");
            expect(body).not.toContain("private");
        }
    });
});

/**
 * An `operate` step runs `confirm` with nobody asked, so a `confirm` that reaches a system outside
 * this one is refused there (security review 2026-12-14 M15): a plugin's capability or action — an
 * app's slash command run on a RocketChat server was one. The platform's own `confirm` still runs
 * (see "a confirm operation runs rather than asking").
 */
describe("an operate step leans on no outside system unasked", () => {
    it("refuses a plugin capability classed confirm", async () => {
        const document = await containers.create(owner.id, { type: "document", parentId: rootId, title: "d" });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("c", "operate", {
                    operation: "invoke_capability",
                    bindings: { containerId: document.id, capability: "rocketchat.formSteps" }
                })
            ],
            [{ from: "t", fromPort: "done", to: "c", toPort: "after" }]
        );
        const outcome = await run(workflowId);
        const step = outcome.nodes.find((entry) => entry.nodeId === "c") as unknown as { state: string; error: string };
        expect(step.state).toBe("error");
        expect(step.error).toContain("reaches a system outside this one");
    });
});

describe("a graph that cannot run says so instead of running", () => {
    it("refuses a loop", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("a", "transform", { expression: "a", inputs: ["a"] }),
                node("b", "transform", { expression: "a", inputs: ["a"] })
            ],
            [
                { from: "t", fromPort: "container", to: "a", toPort: "a" },
                { from: "a", fromPort: "value", to: "b", toPort: "a" },
                { from: "b", fromPort: "value", to: "a", toPort: "a" }
            ]
        );
        const outcome = await run(workflowId);
        expect(outcome.state).toBe("error");
        expect(outcome.error).toMatch(/loop/i);
        expect(
            await db
                .select()
                .from(workflowRunNodes)
                .where(sql`run_id = ${outcome.id}`)
        ).toHaveLength(0);
    });

    it("refuses a graph with no trigger", async () => {
        const workflowId = await makeWorkflow([node("a", "transform", { expression: "1", inputs: [] })], []);
        const outcome = await run(workflowId);
        expect(outcome.state).toBe("error");
        expect(outcome.error).toMatch(/trigger/i);
    });
});

/**
 * Pressing Run on a graph that starts at an event (ADR 0037).
 *
 * A graph whose only door is `mail.received` used to be untestable by hand: the run entered at that
 * trigger — there is nowhere else to enter — with an empty payload, so every step after it was
 * skipped for want of an input, and the history said the run had finished. The only way to see the
 * graph work was to send yourself a mail.
 *
 * What is asserted here is the whole of the fix: the caller names a **trigger** node, the payload it
 * hands over comes out of that node's ports, the other trigger is skipped as it would be on a real
 * delivery, and the run says in its own history that nothing actually arrived.
 */
describe("a run can pretend an event happened", () => {
    it("enters at the named trigger, with the payload it was given", async () => {
        const workflowId = await makeWorkflow(
            [
                node("mail", "trigger", { trigger: "mail.received" }, 0),
                node("say", "transform", { expression: 'concat("about: ", a)', inputs: ["a"] }, 1)
            ],
            [{ from: "mail", fromPort: "subject", to: "say", toPort: "a" }]
        );

        const outcome = await run(workflowId, { subject: "the roof again" }, "mail");
        expect(outcome.state).toBe("done");
        expect(outcome.nodes.find((entry) => entry.nodeId === "say")?.outputs.value).toBe("about: the roof again");

        // And the history says it was a simulation, so a test today is not read as a delivery later.
        expect(outcome.trigger.id).toBe("mail.received");
        expect(outcome.trigger.label).toMatch(/simulated/i);
    });

    it("skips the other doors, exactly as a real delivery would", async () => {
        const workflowId = await makeWorkflow(
            [
                node("byHand", "trigger", { trigger: "manual" }, 0),
                node("mail", "trigger", { trigger: "mail.received" }, 0),
                node("say", "transform", { expression: "a", inputs: ["a"] }, 1)
            ],
            [{ from: "mail", fromPort: "subject", to: "say", toPort: "a" }]
        );

        const outcome = await run(workflowId, { subject: "hello" }, "mail");
        expect(outcome.nodes.find((entry) => entry.nodeId === "byHand")?.state).toBe("skipped");
        expect(outcome.nodes.find((entry) => entry.nodeId === "say")?.outputs.value).toBe("hello");
    });

    it("refuses to start in the middle of the graph", async () => {
        // A run that could be told to begin at a step would skip the filters that decide whether it
        // should have begun at all. The caller is a dialog reading the same graph, so this is a race
        // rather than an attack — and still the only correct answer.
        const workflowId = await makeWorkflow(
            [
                node("mail", "trigger", { trigger: "mail.received" }, 0),
                node("say", "transform", { expression: "a", inputs: ["a"] }, 1)
            ],
            [{ from: "mail", fromPort: "subject", to: "say", toPort: "a" }]
        );

        const outcome = await run(workflowId, {}, "say");
        expect(outcome.state).toBe("error");
        expect(outcome.error).toMatch(/not a trigger/i);
    });
});

describe("a confirm operation runs rather than asking", () => {
    it("does it, because drawing the step was the approval", async () => {
        const document = await containers.create(owner.id, {
            type: "document",
            parentId: rootId,
            title: `${prefix}-doomed`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                // Deleting is `confirm` in every mode (ADR 0035) and this used to park the run and
                // raise an approval with nobody at the keyboard, which is what ADR 0035 undid: the
                // person picked the operation, wired its argument and turned the workflow on.
                node("d", "operate", { operation: "delete_container", bindings: { containerId: document.id } })
            ],
            [{ from: "t", fromPort: "done", to: "d", toPort: "after" }]
        );

        const started = await app.server.inject({
            method: "POST",
            url: `/api/workflows/${workflowId}/runs`,
            headers: auth(owner.token),
            payload: {}
        });
        const runId = started.json().runId as string;
        await app.server.jobs.idle();

        const outcome = await readRun(workflowId, runId);
        expect(outcome.state).toBe("done");
        expect(outcome.nodes.find((entry) => entry.nodeId === "d")?.state).toBe("done");
        // Deleting is a move to the trash, so the container is still readable and carries the date.
        expect((await containers.get(owner.id, document.id)).deletedAt).not.toBeNull();

        // And nobody was asked. This is the assertion the change is really about: a run on a schedule
        // must not leave a question waiting for somebody who is asleep.
        const outstanding = await app.server.approvals.outstanding(owner.id);
        expect(outstanding.some((request) => request.tool === "delete_container")).toBe(false);
    });
});

/**
 * The agent step, running for real (ADR 0037).
 *
 * The mock provider is enough to drive the whole loop and — more usefully — enough to *observe the
 * bound*, because its behaviour depends on which tools it is offered: given `search_containers` it
 * searches and then answers, and given a list without it, it answers straight away. So "a confined
 * step is not offered the search" is a claim this can check from the outside, on a real run, rather
 * than only in the unit tests over `scope.ts`.
 */
/**
 * A container as a box on the canvas (ADR 0037).
 *
 * The point of the kind is that "which folder" becomes a *thing in the picture* rather than a value
 * in a side panel, and these are the three consequences that are observable from outside: it feeds a
 * step, it fails on itself when its container has gone, and it confines an agent through a wire —
 * which is the same port a binding used to answer, reached the other way.
 */
describe("a container is named on the canvas", () => {
    it("gives a step the container it names, with the title it has now", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-dropped`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("c", "container", { container: folder.id, title: "whatever it was called then" }, 1),
                node("r", "read", {}, 2)
            ],
            [{ from: "c", fromPort: "container", to: "r", toPort: "container" }]
        );

        const outcome = await run(workflowId);
        expect(outcome.state).toBe("done");
        const named = outcome.nodes.find((entry) => entry.nodeId === "c")!;
        expect(named.state).toBe("done");
        // Read at run time rather than trusted from the config: renaming the folder renames the port.
        expect(named.outputs.title).toBe(`${prefix}-dropped`);
        expect(outcome.nodes.find((entry) => entry.nodeId === "r")!.state).toBe("done");
    });

    /**
     * A reference to something that has been deleted fails **here**, with the box to point at, rather
     * than three steps later as an operation complaining about an id nobody recognises.
     */
    it("fails on the box that names it when the container is not there", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("c", "container", { container: uuidv7(), title: "Gone" }, 1),
                node("r", "read", {}, 2)
            ],
            [{ from: "c", fromPort: "container", to: "r", toPort: "container" }]
        );

        const outcome = await run(workflowId);
        const named = outcome.nodes.find((entry) => entry.nodeId === "c")!;
        expect(named.state).toBe("error");
        expect(named.error).toMatch(/not there any more/i);
        // And nothing downstream ran on a dead id.
        expect(outcome.nodes.find((entry) => entry.nodeId === "r")?.state ?? "pending").not.toBe("done");
    });

    /** The wire is the confinement, and it is the same port the binding used to answer. */
    it("confines an agent step through the wire", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-wired`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("c", "container", { container: folder.id, title: folder.title }, 1),
                node("a", "agent", { task: `find ${prefix}`, authority: "read", reach: "container" }, 2)
            ],
            [
                { from: "c", fromPort: "container", to: "a", toPort: "container" },
                { from: "t", fromPort: "done", to: "a", toPort: "after" }
            ]
        );

        const outcome = await run(workflowId);
        expect(outcome.state).toBe("done");
        const step = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(step.state).toBe("done");
        // As in the confinement test above: the mock searches whenever it is offered the tool, so an
        // answer with no search in its summary is a step that was never offered one.
        expect(step.summary).not.toContain("search_containers");
    });
});

describe("an agent step runs inside the authority its graph declared", () => {
    it("does the task and puts its answer on the port", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("a", "agent", { task: "echo filed under Projects", authority: "read", reach: "everything" }, 1)
            ],
            [{ from: "t", fromPort: "done", to: "a", toPort: "after" }]
        );

        const outcome = await run(workflowId);
        expect(outcome.state).toBe("done");
        const step = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(step.state).toBe("done");
        expect(String(step.outputs.answer)).toContain("filed under Projects");
    });

    it("calls the operations it is offered, and says which", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                // Not an `echo`, so the mock searches once and then answers from the hits — which is
                // one real call to a real operation, through the real gate.
                node("a", "agent", { task: `find ${prefix}`, authority: "read", reach: "everything" }, 1)
            ],
            [{ from: "t", fromPort: "done", to: "a", toPort: "after" }]
        );

        const outcome = await run(workflowId);
        expect(outcome.state).toBe("done");
        const step = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(step.state).toBe("done");
        // The summary is what it *did*, which is the question a replayed canvas is read to answer.
        expect(step.summary).toContain("search_containers");
    });

    /**
     * The bound, observed from outside. The mock searches whenever it is given the tool and answers
     * directly when it is not, so a confined step that produced an answer with **no** calls in its
     * summary is a step that was never offered the search.
     */
    it("is not offered an operation that cannot be confined", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `${prefix}-confined`
        });
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node(
                    "a",
                    "agent",
                    {
                        task: `find ${prefix}`,
                        authority: "read",
                        reach: "container",
                        bindings: { container: folder.id }
                    },
                    1
                )
            ],
            [{ from: "t", fromPort: "done", to: "a", toPort: "after" }]
        );

        const outcome = await run(workflowId);
        expect(outcome.state).toBe("done");
        const step = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(step.state).toBe("done");
        expect(step.summary).not.toContain("search_containers");
    });

    /**
     * A confined step with nothing to be confined to fails **at the step**, not at the start.
     *
     * That is the design and not a gap: a missing required input is not fatal to a graph (see
     * `GraphProblem.fatal`), because the arms of a branch that never fires must not stop the arm that
     * does. What matters here is that it does not quietly run *unconfined* — the node errors, and
     * nothing it might have called happened.
     */
    it("errors rather than running unconfined when it is confined to nothing", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("a", "agent", { task: "echo nowhere", authority: "read", reach: "container" }, 1)
            ],
            [{ from: "t", fromPort: "done", to: "a", toPort: "after" }]
        );

        const outcome = await run(workflowId);
        const step = outcome.nodes.find((entry) => entry.nodeId === "a");
        // Skipped, because a required input with no wire and no binding means the node never runs —
        // which is the safe outcome. What must not happen is a `done` with an answer in it.
        expect(step?.state === "skipped" || step?.state === "error").toBe(true);
        expect(step?.outputs.answer).toBeUndefined();
    });

    it("errors rather than running when it has no task", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "manual" }),
                node("a", "agent", { task: "", authority: "read", reach: "everything" }, 1)
            ],
            [{ from: "t", fromPort: "done", to: "a", toPort: "after" }]
        );

        const outcome = await run(workflowId);
        const step = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(step.state).toBe("error");
        expect(step.outputs.answer).toBeUndefined();
    });
});

/**
 * The platform's own skills, against the catalogue they teach (ADR 0057).
 *
 * A skill fails silently and at a distance. A body naming a step that has been renamed produces a
 * refusal inside a turn, about the step, hours after the rename — and the page that sent the model
 * there is never mentioned. Nothing in the product surfaces it.
 *
 * So the worked example is fed through the same two functions `write_workflow` calls, `readSpec` and
 * `build`, against a **real** catalogue assembled from what this instance has installed. That is the
 * strongest argument for keeping an example in a declared field rather than in prose: prose cannot be
 * run, and this can.
 */
describe("the skills teach steps that exist", () => {
    async function catalogue(): Promise<{
        templates: WorkflowNodeTemplate[];
        containerTypes: WorkflowContainerType[];
    }> {
        const workflowId = await makeWorkflow([], []);
        const response = await app.server.inject({
            method: "GET",
            url: `/api/workflows/${workflowId}/catalogue`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        return { templates: body.templates, containerTypes: body.containerTypes };
    }

    it("names only steps this instance has", async () => {
        const ctx = await catalogue();
        const known = new Set(ctx.templates.map((template) => template.id));
        for (const skill of platformSkills) {
            for (const id of [...skill.body.matchAll(/`((?:operate|trigger|transform):[A-Za-z0-9_.-]+)`/g)]) {
                expect(known, `${skill.id} names ${id[1]}`).toContain(id[1]!);
            }
        }
    });

    it("has a worked example that builds into a graph with nothing fatal in it", async () => {
        const ctx = await catalogue();
        const examples = platformSkills.flatMap((skill) =>
            [...skill.body.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => ({
                skill: skill.id,
                args: JSON.parse(match[1]!) as Record<string, unknown>
            }))
        );
        // The workflow skill has one, and if it ever has none this test has stopped testing anything.
        const graphs = examples.filter((example) => Array.isArray(example.args.steps));
        expect(graphs.length).toBeGreaterThan(0);

        for (const example of graphs) {
            const graph = build(readSpec(example.args), ctx);
            const planned = plan(graph, ctx);
            expect(planned.fatal, `${example.skill}: the example cannot run as written`).toBe(false);
            expect(
                planned.problems.map((problem) => problem.message),
                `${example.skill}: the example is not a finished graph`
            ).toEqual([]);
        }
    });
});

describe("a notification is sent as its workflow (ADR 0053)", () => {
    const tell = (title: string) =>
        makeWorkflow(
            [node("t", "trigger", { trigger: "manual" }), node("n", "notify", { bindings: { title } }, 1)],
            [{ from: "t", fromPort: "done", to: "n", toPort: "after" }]
        );
    const received = (title: string) =>
        db
            .select()
            .from(notifications)
            .where(sql`user_id = ${owner.id} and title = ${title}`);

    afterEach(async () => {
        await app.server.notifications.setMutes(owner.id, []);
    });

    // Two runs that notify, and `jobs.idle()` waits out each one's held push (`PUSH_GRACE_MS`, 3 s),
    // so this is about seven seconds on a quiet machine: past vitest's default of five.
    it(
        "names the workflow as the source, and a mute on it silences that workflow only",
        { timeout: 30_000 },
        async () => {
            const noisyTitle = `${prefix}-noisy`;
            const quietTitle = `${prefix}-quiet`;
            const noisy = await tell(noisyTitle);
            const quiet = await tell(quietTitle);

            await run(noisy);
            const [first] = await received(noisyTitle);
            expect(first?.source).toBe(`workflow:${noisy}`);

            await app.server.notifications.setMutes(owner.id, [{ source: `workflow:${noisy}`, kind: "*" }]);
            const muted = await run(noisy);
            // The run is not the thing that was muted: it finishes, and the step says it did its part.
            expect(muted.state).toBe("done");
            expect(muted.nodes.find((entry) => entry.nodeId === "n")?.state).toBe("done");
            expect(await received(noisyTitle)).toHaveLength(1);

            await run(quiet);
            expect((await received(quietTitle)).map((row) => row.source)).toEqual([`workflow:${quiet}`]);
        }
    );
});
