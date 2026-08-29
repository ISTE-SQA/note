import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatService } from "../src/agent/chats.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AgentTurns } from "../src/agent/turns.js";
import type { ApprovalService } from "../src/agent/approvals.js";
import { InlineJobs } from "../src/jobs/queue.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import type { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, chatTurns, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { AgentEvent, ApprovalRequest } from "@note/protocol";
import type { LlmProvider, LlmRequest, ProviderEvent } from "../src/agent/provider.js";

/**
 * What a sticky grant answers for (ADR 0035).
 *
 * "Approve and stop asking for this in this conversation" writes a row keyed by `(chat, tool)`, and
 * is offered only for `write`. A tool name is not a class, though: `classify` exists precisely to
 * make one call of a tool `confirm` while another is `write` — renaming a container the agent made
 * this turn against renaming somebody else's — and `invoke_capability`/`run_action` dispatch to a
 * whole manifest's worth of classes under one name. So the grant has to be consulted against the
 * class of *this* call, or one click erases the class that exists because it cannot be stickied.
 */
const prefix = `sticky-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let chats: ChatService;
let containers: ContainerService;
let turnJobs: InlineJobs;
let approvals: ApprovalService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

/** Emits one scripted tool call on the first round, then plain text. */
class ScriptedProvider implements LlmProvider {
    readonly name = "mock" as const;
    constructor(private readonly call: { name: string; args: Record<string, unknown> }) {}
    async models() {
        return [];
    }
    defaultModel() {
        return "scripted";
    }
    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        const answered = request.messages.some((message) => message.role === "tool");
        if (!answered && request.tools.length > 0) {
            yield {
                type: "toolCalls",
                calls: [{ id: uuidv7(), name: this.call.name, arguments: JSON.stringify(this.call.args) }]
            };
            return;
        }
        yield { type: "text", delta: "done" };
    }
}

/**
 * Waits until the turn is over **or has parked on a question**, which is the outcome this probe is
 * about. A parked turn keeps its row forever, so waiting for the row to go away is a wait for a
 * timeout; a pending approval is the positive signal that it stopped to ask.
 */
async function settled(jobs: InlineJobs, chatId: string): Promise<void> {
    const deadline = Date.now() + 8_000;
    for (;;) {
        await jobs.idle();
        const [row] = await db.select({ id: chatTurns.id }).from(chatTurns).where(eq(chatTurns.chatId, chatId));
        if (!row || Date.now() > deadline) {
            return;
        }
        if ((await approvals.outstanding(owner.id)).length > 0) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

/** Runs one turn with a provider scripted to make exactly `call`, and reports what happened. */
async function runWith(
    chatId: string,
    call: { name: string; args: Record<string, unknown> }
): Promise<{ asked: ApprovalRequest[]; events: AgentEvent[] }> {
    const runtime = new AgentRuntime({
        db,
        acl: new AclService(db),
        containers,
        types: new ContainerTypeRegistry(db, app.server.log),
        projection: app.server.documentProjection,
        crdt: new CrdtService(db, app.server.log),
        search: app.server.searchService,
        content: app.server.contentWriter,
        text: app.server.textProjection,
        plugins: app.server.pluginRegistry,
        memory: app.server.agentMemory,
        upstream: app.server.upstreamSearch,
        workflows: app.server.workflowAuthoring,
        approvals,
        chats,
        provider: new ScriptedProvider(call),
        log: app.server.log
    });
    const local = new AgentTurns({
        db,
        chats,
        runtime,
        approvals,
        jobs: turnJobs,
        search: app.server.searchService,
        log: app.server.log
    });
    local.register();
    const events: AgentEvent[] = [];
    local.onEvent = (_userId, _chatId, _nodeId, event) => events.push(event);
    await local.send({
        userId: owner.id,
        chatId,
        userNodeId: uuidv7(),
        agentNodeId: uuidv7(),
        parentId: null,
        text: "go",
        context: []
    });
    await settled(turnJobs, chatId);
    // The rows are the truth: an ask is a pending approval row, whoever was listening.
    return { asked: await approvals.outstanding(owner.id), events };
}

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
    chats = app.server.chats;
    approvals = app.server.approvals;
    turnJobs = new InlineJobs(app.server.log);
    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from agent_grant where chat_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(sql`delete from agent_approval where user_id in ${ids}`);
        await db.execute(
            sql`delete from chat_message where chat_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(
            sql`delete from chat where container_id in (select id from container where owner_id in ${ids})`
        );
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

describe("a sticky grant taken on a write call", () => {
    it("does not wave through a confirm call of the same tool", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        // A container the *user* made, so renaming it classifies `confirm` (ADR 0035's escalation).
        const theirs = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Somebody else's folder",
            icon: null,
            config: null,
            linkTo: null
        });

        // --- baseline: the same call, in a chat with no grant, must ask -------------------------
        const clean = await chats.create(owner.id, {});
        await chats.update(owner.id, clean.containerId, { mode: "ask" });
        const first = await runWith(clean.containerId, {
            name: "rename_container",
            args: { containerId: theirs.id, title: "Renamed once" }
        });
        expect(
            first.asked.map((r) => r.tool),
            "a confirm call asks"
        ).toContain("rename_container");
        expect((await containers.get(owner.id, theirs.id)).title).toBe("Somebody else's folder");
        for (const request of first.asked) {
            await approvals.withdraw(request.id);
        }

        // --- the same call, in a chat that stickied a `write` call of this tool ------------------
        const granted = await chats.create(owner.id, {});
        await chats.update(owner.id, granted.containerId, { mode: "ask" });
        // The button ADR 0035 offers only for `write`. It writes a row keyed by (chat, tool).
        const written = await approvals.request({
            userId: owner.id,
            chatId: granted.containerId,
            tool: "rename_container",
            risk: "write",
            question: "Rename the folder the agent just made",
            args: {}
        });
        await approvals.answer(owner.id, written.id, "approveAlways");
        expect(await approvals.granted(granted.containerId, "rename_container")).toBe(true);

        const second = await runWith(granted.containerId, {
            name: "rename_container",
            args: { containerId: theirs.id, title: "Renamed twice" }
        });
        const title = (await containers.get(owner.id, theirs.id)).title;
        expect(title, "the confirm call must not have run unasked").toBe("Somebody else's folder");
        expect(
            second.asked.map((r) => r.tool),
            "a confirm call must still ask, despite the write grant"
        ).toContain("rename_container");
    });
});

/**
 * Consent to a container is consent to what goes in it (ADR 0094).
 *
 * The complaint this answers is not subtle: in ask mode, "make me a folder for the trip" was one
 * question, and then putting the first page in it was another, and the second page a third. Every one
 * of them was the same decision, asked again in smaller pieces, and the mode was unusable for
 * anything with more than one step.
 *
 * `agent_owned_container` is the record of the yes. A `write` whose every container argument is in it
 * runs without asking; everything else is untouched — a container the person made themselves still
 * asks, and `confirm` is still `confirm`, because a set of things you agreed to exist says nothing
 * about deleting them.
 */
describe("what the assistant made with your consent", () => {
    /** A folder, and a conversation that is recorded as having made it. */
    async function folderMadeIn(chatId: string | null): Promise<string> {
        const root = await containers.ensureUserRoot(owner.id);
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "A folder the assistant made",
            icon: null,
            config: null,
            linkTo: null
        });
        await approvals.recordOwned(chatId, [folder.id]);
        return folder.id;
    }

    /** What is under a container, as the tests read it. */
    async function listing(parentId: string) {
        const page = await containers.children(owner.id, parentId, { limit: 50, includeDeleted: false });
        return page.items;
    }

    /**
     * One turn, and the questions **this conversation** stopped on.
     *
     * `outstanding` is per person, by design — a question is addressed to somebody, not to a chat —
     * so it also holds whatever the suite above left pending. Filtering here rather than tidying
     * there keeps each test's assertion about its own conversation.
     */
    async function asksOf(chatId: string, call: { name: string; args: Record<string, unknown> }) {
        const { asked } = await runWith(chatId, call);
        return asked.filter((request) => request.chatId === chatId);
    }

    async function askingChat(): Promise<string> {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        return chat.containerId;
    }

    it("puts a page in it without asking again", async () => {
        const chatId = await askingChat();
        const folder = await folderMadeIn(chatId);

        const asked = await asksOf(chatId, {
            name: "create_container",
            args: { parentId: folder, type: "document", title: "A page inside it" }
        });

        expect(
            asked.map((request) => request.tool),
            "the yes to the folder covered this"
        ).toEqual([]);
        const children = await listing(folder);
        expect(children.map((child) => child.title)).toEqual(["A page inside it"]);
    });

    it("asks for the same call in a conversation that approved nothing", async () => {
        const chatId = await askingChat();
        // Made, but not by this conversation: the folder is recorded against another chat.
        const elsewhere = await askingChat();
        const folder = await folderMadeIn(elsewhere);

        const asked = await asksOf(chatId, {
            name: "create_container",
            args: { parentId: folder, type: "document", title: "A page nobody agreed to" }
        });

        expect(asked.map((request) => request.tool)).toEqual(["create_container"]);
        expect(await listing(folder)).toEqual([]);
        for (const request of asked) {
            await approvals.withdraw(request.id);
        }
    });

    it("still asks to move it somewhere it did not make", async () => {
        const chatId = await askingChat();
        const folder = await folderMadeIn(chatId);
        const page = await containers.create(owner.id, {
            type: "document",
            parentId: folder,
            title: "A page it made",
            icon: null,
            config: null,
            linkTo: null
        });
        await approvals.recordOwned(chatId, [page.id]);
        const theirs = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "A folder the person made",
            icon: null,
            config: null,
            linkTo: null
        });

        // Both ends have to be inside: this one names a destination nobody agreed to.
        const asked = await asksOf(chatId, {
            name: "move_container",
            args: { containerId: page.id, parentId: theirs.id }
        });

        expect(asked.map((request) => request.tool)).toEqual(["move_container"]);
        expect((await containers.get(owner.id, page.id)).parentId).toBe(folder);
        for (const request of asked) {
            await approvals.withdraw(request.id);
        }
    });

    it("still asks to delete it, because confirm cannot be waved", async () => {
        const chatId = await askingChat();
        const folder = await folderMadeIn(chatId);

        const asked = await asksOf(chatId, { name: "delete_container", args: { containerId: folder } });

        expect(asked.map((request) => request.tool)).toEqual(["delete_container"]);
        expect((await containers.get(owner.id, folder)).title).toBe("A folder the assistant made");
        for (const request of asked) {
            await approvals.withdraw(request.id);
        }
    });

    it("says in the question that the yes reaches inside", async () => {
        const chatId = await askingChat();
        const root = await containers.ensureUserRoot(owner.id);

        const asked = await asksOf(chatId, {
            name: "create_container",
            args: { parentId: root.id, type: "directory", title: "Somewhere new" }
        });

        expect(asked).toHaveLength(1);
        expect(asked[0]!.grantsContents, "a call that makes a container says what yes covers").toBe(true);
        for (const request of asked) {
            await approvals.withdraw(request.id);
        }
    });

    it("does not say it about a call that makes nothing", async () => {
        const chatId = await askingChat();
        const theirs = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "Theirs to rename",
            icon: null,
            config: null,
            linkTo: null
        });

        const asked = await asksOf(chatId, {
            name: "rename_container",
            args: { containerId: theirs.id, title: "Renamed" }
        });

        expect(asked).toHaveLength(1);
        expect(asked[0]!.grantsContents).toBe(false);
        for (const request of asked) {
            await approvals.withdraw(request.id);
        }
    });

    it("remembers what a settled turn made, which is the whole point of the table", async () => {
        const chat = await chats.create(owner.id, {});
        // Auto mode: a `write` is not asked about, so this is the turn writing the record rather
        // than an approval writing it. The turn then settles and its row is deleted — which is
        // exactly what used to take the fact with it.
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const root = await containers.ensureUserRoot(owner.id);

        await runWith(chat.containerId, {
            name: "create_container",
            args: { parentId: root.id, type: "directory", title: "Made in a turn that is over" }
        });

        const folder = (await listing(root.id)).find((child) => child.title === "Made in a turn that is over");
        expect(folder, "the turn created it").toBeDefined();
        expect(await approvals.ownedIn(chat.containerId)).toContain(folder!.id);
    });
});
