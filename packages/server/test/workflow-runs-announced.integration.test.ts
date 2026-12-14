import { putNode } from "@note/container-model";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent, ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers as containerTable, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * A run's start and its end reach every open view of the workflow (2026-12-14).
 *
 * The Runs tab read the history once and polled only while a run it already showed was unfinished,
 * so a run started by a trigger, the assistant or another device never appeared until the view was
 * reopened. The runner now announces both moments as an `updated` change of the workflow container —
 * and only announces: the row is not written, so a run does not move the workflow's modification time.
 */

const prefix = `wrun-${Date.now()}`;
const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let rootId: string;

beforeAll(async () => {
    const config = loadConfig({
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
    await db.insert(users).values({ id: owner.id, email: owner.email, displayName: owner.email, role: "member" });
    rootId = (await containers.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        await db.execute(
            sql`delete from workflow_run_node where run_id in (select id from workflow_run where user_id = ${owner.id})`
        );
        await db.execute(sql`delete from workflow_run where user_id = ${owner.id}`);
        await db.execute(sql`delete from workflow_trigger where user_id = ${owner.id}`);
        await db.execute(sql`delete from container where owner_id = ${owner.id}`);
        await db.execute(sql`delete from "user" where id = ${owner.id}`);
    }
    await app?.close();
    await close?.();
});

/** The workflow's `rev`, which a write moves and an announcement does not. */
async function revOf(id: string): Promise<number> {
    const [row] = await db.select({ rev: containerTable.rev }).from(containerTable).where(eq(containerTable.id, id));
    return row!.rev;
}

describe("a run is announced to the workflow's views", () => {
    it("announces the start and the end, and writes nothing to the row", async () => {
        const workflow = await containers.create(owner.id, { type: "workflow", parentId: rootId, title: "Announced" });
        await app.server.crdtService.mutate(workflow.id, "content", (doc) => {
            putNode(doc, { id: "start", kind: "trigger", x: 0, y: 0, config: { trigger: "manual" } });
        });
        await app.server.jobs.idle();
        const before = await revOf(workflow.id);

        const heard: ContainerChangeEvent[] = [];
        const stop = containers.onChange((event) => {
            if (event.containerId === workflow.id) {
                heard.push(event);
            }
        });
        try {
            const runId = await app.server.workflows.runner.start({
                workflowId: workflow.id,
                userId: owner.id,
                trigger: { id: "manual", label: "Run by hand", payload: {} }
            });
            await app.server.jobs.idle();
            const [run] = await db.execute<{ state: string }>(sql`select state from workflow_run where id = ${runId}`);
            expect(run?.state).toBe("done");
        } finally {
            stop();
        }

        expect(heard).toEqual([
            { containerId: workflow.id, parentId: rootId, change: "updated" },
            { containerId: workflow.id, parentId: rootId, change: "updated" }
        ]);
        expect(await revOf(workflow.id)).toBe(before);
    });
});
