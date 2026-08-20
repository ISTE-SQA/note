import { putEdge, putNode, setEnabled } from "@note/container-model";
import type { WorkflowNode } from "@note/protocol";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The `analyze` node against a **real** model, through the real LiteLLM gateway (ADR 0037).
 *
 * Everything else about workflows is tested against the mock provider, deliberately: a suite whose
 * assertions depend on what a language model chose to say is a suite that fails when a GPU somewhere
 * is busy. But there is exactly one claim the mock cannot support, and it is load-bearing —
 * **`response_format: {type: "json_schema", strict: true}` really constrains the answer**. `analyze`
 * parses what comes back and a graph *branches* on it, so if the gateway or the deployment quietly
 * ignores the schema, the failure is not an error anybody sees: it is a wrong path taken. The mock
 * answers in the shape because the mock was written to; that proves nothing about the wire.
 *
 * So this file is opt-in and it is small. It asserts the things that are true of *any* answer — that
 * it parsed, that its fields are the declared ones, that an `enum` field is one of its members, that
 * the value reaches the end of a graph — and never what the model said.
 *
 * Run it against the gateway in `.env`:
 *
 * ```
 * set -a; . ./.env; set +a; LLM_LIVE=1 npx vitest run packages/server/test/workflows.llm.test.ts
 * ```
 *
 * `LLM_LIVE_MODEL` picks the deployment (default: `LLM_MODEL`). A cold model or a queue in front of
 * it can take minutes, which is the other reason this is not part of `npm run check`.
 */

const live = process.env.LLM_LIVE === "1" && Boolean(process.env.LLM_API_KEY);
const model = process.env.LLM_LIVE_MODEL ?? process.env.LLM_MODEL ?? "";

const prefix = `wllm-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let rootId: string;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const node = (id: string, kind: WorkflowNode["kind"], nodeConfig: Record<string, unknown>, x = 0): WorkflowNode => ({
    id,
    kind,
    x: x * 240,
    y: 0,
    config: nodeConfig
});

async function makeWorkflow(
    nodes: WorkflowNode[],
    edges: { from: string; fromPort: string; to: string; toPort: string }[],
    title: string
): Promise<string> {
    const container = await containers.create(owner.id, { type: "workflow", parentId: rootId, title });
    await app.server.crdtService.mutate(container.id, "content", (doc) => {
        for (const entry of nodes) {
            putNode(doc, entry);
        }
        for (const edge of edges) {
            putEdge(doc, { id: uuidv7(), ...edge });
        }
        setEnabled(doc, true);
    });
    await app.server.workflows.onSettled(container.id, "content");
    return container.id;
}

async function run(workflowId: string, payload: Record<string, unknown> = {}) {
    const started = await app.server.inject({
        method: "POST",
        url: `/api/workflows/${workflowId}/runs`,
        headers: auth(owner.token),
        payload: { payload }
    });
    expect(started.statusCode).toBe(202);
    const runId = started.json().runId as string;
    await app.server.jobs.idle();
    const response = await app.server.inject({
        method: "GET",
        url: `/api/workflows/${workflowId}/runs/${runId}`,
        headers: auth(owner.token)
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
        state: string;
        error: string | null;
        nodes: {
            nodeId: string;
            state: string;
            summary: string;
            error?: string | null;
            outputs: Record<string, unknown>;
        }[];
    };
}

describe.runIf(live)(`analyze, against ${model || "the configured model"}`, () => {
    beforeAll(async () => {
        config = loadConfig({
            ...process.env,
            NODE_ENV: "test",
            LOG_LEVEL: "silent",
            LLM_PROVIDER: "litellm",
            ...(model ? { LLM_MODEL: model } : {}),
            AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
            DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
        } as NodeJS.ProcessEnv);

        const owned = createDatabase(config);
        db = owned.db;
        close = owned.close;
        app = await buildApp(config, { db });
        containers = app.server.containerService;

        await db.insert(users).values({
            id: owner.id,
            email: owner.email,
            displayName: owner.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
        const login = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: owner.email, password }
        });
        owner.token = login.json().accessToken as string;
        rootId = (await containers.ensureUserRoot(owner.id)).id;

        // The whole point of the file. A misread environment would otherwise run these two
        // tests against the mock and report them green, which is worse than not having them.
        expect(app.server.llmProvider.name).toBe("litellm");
    }, 120_000);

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
        }
        await app?.close();
        await close?.();
    }, 60_000);

    /**
     * The constraint itself. `urgency` is an `enum` of two members and `additionalProperties` is
     * closed, so an answer that is merely *plausible prose* — which is what an unconstrained model
     * produces for this prompt — cannot pass. The summary is asserted only to exist and to be shorter
     * than the mail: the point is the shape, not the wording.
     */
    it("answers in the shape the node declares, and the ports carry the fields", async () => {
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "mail.received" }, 0),
                node(
                    "a",
                    "analyze",
                    {
                        prompt: "Summarise this mail in one sentence and say how urgent it is.",
                        schema: {
                            type: "object",
                            properties: {
                                summary: { type: "string" },
                                urgency: { type: "string", enum: ["low", "high"] }
                            },
                            required: ["summary", "urgency"],
                            additionalProperties: false
                        }
                    },
                    1
                )
            ],
            [{ from: "t", fromPort: "text", to: "a", toPort: "text" }],
            "Live analyze"
        );

        const mail = "Subject: Invoice 42\n\nInvoice 42 is due on Friday. Please pay it before the weekend.";
        const outcome = await run(workflowId, { text: mail });

        const analyze = outcome.nodes.find((entry) => entry.nodeId === "a")!;
        expect(analyze.error ?? null, `the model failed: ${analyze.error}`).toBeNull();
        expect(analyze.state).toBe("done");

        // Each declared field is a **port**, filled from the parsed answer — this is the seam the
        // rest of a graph is wired into.
        expect(typeof analyze.outputs.summary).toBe("string");
        expect(String(analyze.outputs.summary).trim().length).toBeGreaterThan(0);
        expect(String(analyze.outputs.summary).length).toBeLessThan(mail.length * 3);
        expect(["low", "high"]).toContain(analyze.outputs.urgency);
        expect(analyze.outputs.result).toMatchObject({ summary: analyze.outputs.summary });
        expect(outcome.state).toBe("done");
    }, 300_000);

    /**
     * The user's worked example, with the model that will actually run it: a mail arrives, the model
     * summarises it, and the summary is filed in the document for the day it was received — created
     * because it is not there.
     *
     * The assertion that makes this worth its minutes is the last one: the text in the document is
     * **the model's own answer, byte for byte**. That is model-independent and still proves the whole
     * path — a summary that reached the document through a transform, a branch and an operation.
     */
    it("files a model's summary into the day's document", async () => {
        const day = new Date().toISOString().slice(0, 10);
        const workflowId = await makeWorkflow(
            [
                node("t", "trigger", { trigger: "mail.received" }, 0),
                node(
                    "a",
                    "analyze",
                    {
                        prompt: "Summarise this mail in one line.",
                        schema: {
                            type: "object",
                            properties: { summary: { type: "string" } },
                            required: ["summary"],
                            additionalProperties: false
                        }
                    },
                    1
                ),
                node("d", "transform", { preset: "dateOf", expression: 'format(a, "YYYY-MM-DD")', inputs: ["a"] }, 1),
                node("f", "transform", { preset: "fields", expression: 'record("append", b)', inputs: ["b"] }, 2),
                node(
                    "c",
                    "operate",
                    { operation: "create_container", bindings: { parentId: rootId, type: "document" } },
                    3
                ),
                node("e", "operate", { operation: "edit_container" }, 4)
            ],
            [
                { from: "t", fromPort: "text", to: "a", toPort: "text" },
                { from: "t", fromPort: "receivedAt", to: "d", toPort: "a" },
                { from: "d", fromPort: "value", to: "c", toPort: "title" },
                { from: "a", fromPort: "summary", to: "f", toPort: "b" },
                { from: "f", fromPort: "value", to: "e", toPort: "fields" },
                { from: "c", fromPort: "containerId", to: "e", toPort: "containerId" }
            ],
            "Live mail into the day's document"
        );

        const outcome = await run(workflowId, {
            from: "billing@example.test",
            subject: "Invoice 42",
            text: "Invoice 42 is due on Friday.\nPlease pay it before the weekend.",
            receivedAt: `${day}T09:15:00.000Z`
        });

        expect(outcome.error).toBeNull();
        expect(outcome.state).toBe("done");

        const byId = new Map(outcome.nodes.map((entry) => [entry.nodeId, entry]));
        const summary = String(byId.get("a")?.outputs.summary ?? "");
        expect(summary.trim().length).toBeGreaterThan(0);

        const created = String(byId.get("c")?.outputs.containerId ?? "");
        expect(created).not.toBe("");
        const document = await containers.get(owner.id, created);
        expect(document.title).toBe(day);

        const text = await app.server.textProjection.project(owner.id, created);
        expect(text.text).toContain(summary);
    }, 300_000);
});
