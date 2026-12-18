import { putEdge, putNode, setEnabled } from "@note/container-model";
import type { WorkflowNode } from "@note/protocol";
import { sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, identities, notifications, users, workflowRuns } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * A question the assistant asks in a chat is a trigger, and a notification about it is read like a
 * chat message (ADR 0235).
 *
 * The reported wish: "these chat requests should be a container/event whatever, so that I can send
 * notifications for them which are also only shown as not read if the chat is not open like this
 * already works for RC". The shell's half — read when the chat is on screen — is the rule every
 * `readWhenOpened` notification already follows; what is proved here is the server's half: the trigger
 * fires once per question, for the one person it is put to, with the chat as its container, and the
 * notification stops being unread once the question is no longer waiting.
 */

const prefix = `aptrig-${Date.now()}`;
const password = "test-password-not-secret";

let app: App;
let db: Database;
let close: () => Promise<void>;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
const guest = { id: uuidv7(), email: `${prefix}-guest@example.test` };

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

/**
 * A workflow in `userId`'s root: the approval trigger wired into a notify step that is read when its
 * container is opened, turned on by that person and subscribed.
 */
async function notifyingWorkflow(userId: string): Promise<string> {
    const rootId = (await app.server.containerService.ensureUserRoot(userId)).id;
    const workflow = await app.server.containerService.create(userId, {
        type: "workflow",
        parentId: rootId,
        title: `${prefix} tell me what it asks`
    });
    const nodes: WorkflowNode[] = [
        { id: "t", kind: "trigger", x: 0, y: 0, config: { trigger: "agent.approvalRequested" } },
        { id: "n", kind: "notify", x: 240, y: 0, config: { readWhenOpened: true } }
    ];
    const edges = [
        { from: "t", fromPort: "question", to: "n", toPort: "title" },
        { from: "t", fromPort: "container", to: "n", toPort: "container" },
        { from: "t", fromPort: "done", to: "n", toPort: "after" }
    ];
    await app.server.crdtService.mutate(workflow.id, "content", (doc) => {
        nodes.forEach((node) => putNode(doc, node));
        edges.forEach((edge) => putEdge(doc, { id: uuidv7(), ...edge }));
        setEnabled(doc, false);
    });
    // Turned on as a person's update over the sync socket does, so they are its enabler (ADR 0112).
    const peer = new LoroDoc();
    peer.import((await app.server.crdtService.document(workflow.id, "content")).export({ mode: "snapshot" }));
    const from = peer.oplogVersion();
    setEnabled(peer, true);
    peer.commit();
    await app.server.crdtService.applyUpdate(
        workflow.id,
        "content",
        peer.export({ mode: "update", from }),
        `${prefix}-peer`,
        userId
    );
    await app.server.workflows.onSettled(workflow.id, "content");
    return workflow.id;
}

/** Asks `userId` something in `chatId`, as a parked turn does. */
function ask(userId: string, chatId: string | null, question: string, id = uuidv7()) {
    return app.server.approvals.request({
        userId,
        chatId,
        id,
        tool: "create_container",
        risk: "write",
        question,
        args: {}
    });
}

/** What one person was told with this title. */
function told(userId: string, title: string) {
    return db
        .select()
        .from(notifications)
        .where(sql`${notifications.userId} = ${userId} and ${notifications.title} = ${title}`);
}

function runsOf(workflowId: string) {
    return db
        .select()
        .from(workflowRuns)
        .where(sql`${workflowRuns.workflowId} = ${workflowId}`);
}

let ownerWorkflow: string;
let guestWorkflow: string;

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
    for (const user of [owner, guest]) {
        await createUser(user);
    }
    ownerWorkflow = await notifyingWorkflow(owner.id);
    guestWorkflow = await notifyingWorkflow(guest.id);
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from workflow_run_node where run_id in (select id from workflow_run where user_id in ${ids})`
        );
        await db.execute(sql`delete from workflow_run where user_id in ${ids}`);
        await db.execute(sql`delete from workflow_trigger where user_id in ${ids}`);
        await db.execute(sql`delete from agent_approval where user_id in ${ids}`);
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
});

// Every run that notifies is held by `jobs.idle()` for the push grace (3 s), so these are slow.
describe("a question in a chat starts the workflows that asked for it", { timeout: 60_000 }, () => {
    it("notifies the person it is put to, about the chat, once per question", async () => {
        const chat = await app.server.chats.create(owner.id, {});
        // Shared, so the guest could see the chat — and must still not hear the owner's question.
        await app.server.sharing.share(owner.id, chat.containerId, [{ subjectId: guest.id, level: "edit" }]);
        const question = `${prefix} may I make a folder?`;
        const id = uuidv7();
        const asked = await ask(owner.id, chat.containerId, question, id);
        expect(asked.expiresAt).toBeNull();
        // The same id again — a parked turn re-asking after a resume — is the same question.
        await ask(owner.id, chat.containerId, question, id);
        await app.server.jobs.idle();

        const rows = await told(owner.id, question);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            containerId: chat.containerId,
            readWhenOpened: true,
            readAt: null,
            source: `workflow:${ownerWorkflow}`
        });
        expect(await runsOf(guestWorkflow), "nobody else's workflow hears it").toHaveLength(0);
        expect(await told(guest.id, question)).toHaveLength(0);
    });

    it("is read once the question is answered, and not while another one waits there", async () => {
        const chat = await app.server.chats.create(owner.id, {});
        const first = `${prefix} first question`;
        const second = `${prefix} second question`;
        const firstAsked = await ask(owner.id, chat.containerId, first);
        const secondAsked = await ask(owner.id, chat.containerId, second);
        await app.server.jobs.idle();
        expect(await told(owner.id, first)).toHaveLength(1);

        await app.server.approvals.answer(owner.id, firstAsked.id, "reject");
        expect((await told(owner.id, first))[0]?.readAt, "still a question waiting in this chat").toBeNull();

        // Stop takes the last one back, which ends the wait as surely as an answer does.
        await app.server.approvals.withdraw(secondAsked.id);
        expect((await told(owner.id, first))[0]?.readAt).not.toBeNull();
        expect((await told(owner.id, second))[0]?.readAt).not.toBeNull();
    });

    it("fires nothing for a workflow's own question, which has no chat", async () => {
        const before = (await runsOf(ownerWorkflow)).length;
        const asked = await ask(owner.id, null, `${prefix} from a graph`);
        await app.server.jobs.idle();
        expect(asked.expiresAt, "and a workflow's question still lapses").not.toBeNull();
        expect(await runsOf(ownerWorkflow)).toHaveLength(before);
        await app.server.approvals.withdraw(asked.id);
    });
});
