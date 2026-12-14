import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRegistry, PullBudget } from "../src/agent/operations/index.js";
import { ApprovalService } from "../src/agent/approvals.js";
import type { ChatService } from "../src/agent/chats.js";
import type { MemoryStore } from "../src/agent/memory.js";
import type { LlmProvider, LlmRequest, ProviderEvent } from "../src/agent/provider.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AgentTurns } from "../src/agent/turns.js";
import { hashPassword } from "../src/auth/passwords.js";
import { AuthService } from "../src/auth/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import type { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, chatTurns, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { InlineJobs } from "../src/jobs/queue.js";

/**
 * What the assistant remembers, and what it does when a conversation outgrows the model (ADR 0050).
 *
 * Both halves are asserted from the **outside**: what reached the provider. That is the only place
 * either feature is real — a memory that is stored and not sent is not a memory, and a summary that
 * is written and not substituted has not compacted anything. The scripted provider therefore keeps
 * every request it was given, and the assertions read them.
 */

const prefix = `mem-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let chats: ChatService;
let auth: AuthService;
let memory: MemoryStore;
let rootId: string;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test` };

/** Answers `text` to an ordinary round, and something recognisable to a summarisation. */
class ScriptedProvider implements LlmProvider {
    readonly name = "mock" as const;
    readonly seen: LlmRequest[] = [];

    constructor(private readonly answer = "done") {}

    defaultModel(): string {
        return "scripted";
    }

    async models() {
        return [{ id: "scripted", label: "Scripted", isDefault: true }];
    }

    /** Which requests were summarisations, which is how "was it compacted again" is asked. */
    get summarisations(): LlmRequest[] {
        return this.seen.filter((request) => request.messages[0]?.content.startsWith("Summarise this conversation"));
    }

    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        // A conversation is named after its first answer (`nameChat`), off the turn's path: answered
        // with nothing, and not kept, so `seen.at(-1)` is still the turn's own request.
        if (request.responseFormat?.name === "chat_title") {
            return;
        }
        this.seen.push(request);
        const summarising = request.messages[0]?.content.startsWith("Summarise this conversation");
        yield { type: "text", delta: summarising ? "They were talking about the roof." : this.answer };
    }
}

function instance(provider: LlmProvider) {
    const acl = new AclService(db);
    const approvals = new ApprovalService(db, app.server.log);
    const runtime = new AgentRuntime({
        db,
        acl,
        containers,
        types: new ContainerTypeRegistry(db, app.server.log),
        projection: app.server.documentProjection,
        crdt: new CrdtService(db, app.server.log),
        search: app.server.searchService,
        text: app.server.textProjection,
        plugins: app.server.pluginRegistry,
        memory,
        approvals,
        content: app.server.contentWriter,
        chats,
        provider,
        log: app.server.log
    });
    const jobs = new InlineJobs(app.server.log);
    const turns = new AgentTurns({
        db,
        chats,
        runtime,
        approvals,
        jobs,
        search: app.server.searchService,
        log: app.server.log
    });
    turns.register();
    approvals.onSettled(async (approval) => {
        await turns.onApprovalAnswered(approval.id);
    });
    return { turns, approvals, jobs };
}

async function settled(jobs: InlineJobs, chatId: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    for (;;) {
        await jobs.idle();
        const [row] = await db.select({ id: chatTurns.id }).from(chatTurns).where(eq(chatTurns.chatId, chatId));
        if (!row || Date.now() > deadline) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

/** One turn, start to finish, with the given provider. */
async function turn(provider: ScriptedProvider, chatId: string, text: string, userId = owner.id): Promise<void> {
    const { turns, jobs } = instance(provider);
    await turns.send({
        userId,
        chatId,
        userNodeId: uuidv7(),
        agentNodeId: uuidv7(),
        parentId: (await chats.activePath(chatId)).at(-1)?.id ?? null,
        text,
        context: []
    });
    await settled(jobs, chatId);
}

const systemOf = (provider: ScriptedProvider): string => provider.seen.at(-1)?.messages[0]?.content ?? "";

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
    auth = new AuthService(db, config, app.server.log);
    // The app's own: a transcript is the container's `chat@1` document now, so a service built here
    // without the CRDT publisher would write turns nothing on the wire ever hears about.
    chats = app.server.chats;
    // The app's own too: where the document is made depends on the chat folder and on who reaches it,
    // and a store assembled here would test this file's wiring rather than the one that ships.
    memory = app.server.agentMemory;

    for (const user of [owner, stranger]) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
        await containers.ensureUserRoot(user.id);
    }
    rootId = (await containers.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from chat_turn where user_id in ${ids}`);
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

describe("memory is a document in the user's own tree", () => {
    it("makes it on the first thing remembered, and appends to it after that", async () => {
        const first = await memory.remember(owner.id, "Prefers British English");
        expect(first.created).toBe(true);

        const container = await containers.get(owner.id, first.containerId);
        expect(container.type).toBe("document");
        expect(container.title).toBe("Memory");
        // In the folder their chats go in, where they will find it — not in a table they cannot see
        // (ADR 0050; it was the private root until then).
        expect(container.parentId).toBe((await chats.home(owner.id)).id);
        expect(container.parentId).not.toBe(rootId);
        expect((await auth.settingsOf(owner.id)).memoryContainerId).toBe(first.containerId);

        const second = await memory.remember(owner.id, "Their roof is being inspected on Tuesdays");
        expect(second.created).toBe(false);
        expect(second.containerId).toBe(first.containerId);

        const text = await app.server.textProjection.project(owner.id, first.containerId);
        expect(text.text).toContain("Prefers British English");
        expect(text.text).toContain("Their roof is being inspected on Tuesdays");
    });

    it("is in the system message of the next conversation, and only for the person it is about", async () => {
        const chat = await chats.create(owner.id, {});
        const provider = new ScriptedProvider();
        await turn(provider, chat.containerId, "hello");
        expect(systemOf(provider)).toContain("Prefers British English");

        // Somebody else's turn, over the same instance, with a memory of their own that is empty.
        const theirs = await chats.create(stranger.id, {});
        const other = new ScriptedProvider();
        await turn(other, theirs.containerId, "hello", stranger.id);
        expect(systemOf(other)).not.toContain("Prefers British English");
        // And with nothing to say, the block is absent rather than empty: a model told it has an
        // empty memory announces that it has one.
        expect(systemOf(other)).not.toContain("told to remember");
    });

    it("refuses a line too long to be a memory, as an answer rather than a failure", async () => {
        const containerId = (await memory.find(owner.id))!;
        const before = await app.server.textProjection.project(owner.id, containerId);

        // Straight at the operation, because what is being tested is its refusal — a model's
        // willingness to ask for a four-hundred-character memory is not something to script.
        const registry = await buildRegistry({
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
            memory
        });
        const remember = registry.get("remember")!;
        const refused = await remember.run(
            { userId: owner.id, own: new Set<string>(), pulls: new PullBudget(8) },
            { text: "x".repeat(400) }
        );

        expect(refused.summary).toContain("too long");
        expect(refused.detail).toContain("one line");
        const after = await app.server.textProjection.project(owner.id, containerId);
        expect(after.text).toBe(before.text);

        // What a workflow step reads as its outputs is `value` (runner.ts), and the operation's
        // result schema promises it. It was returned under `result`, which nothing reads.
        const kept = await remember.run(
            { userId: owner.id, own: new Set<string>(), pulls: new PullBudget(8) },
            { text: "Keeps the result where a workflow reads it" }
        );
        expect(kept.value).toEqual({ containerId, created: false });
    });

    it("goes in the private root instead when somebody else reaches the chat folder", async () => {
        // The stranger files their chats in a folder shared with the owner, from a parent above it:
        // the share is inherited, which is the case a check of the folder's own grants would miss.
        const strangerRoot = (await containers.ensureUserRoot(stranger.id)).id;
        const team = await containers.create(stranger.id, {
            type: "directory",
            parentId: strangerRoot,
            title: "Team",
            icon: null,
            config: null,
            linkTo: null
        });
        const conversations = await containers.create(stranger.id, {
            type: "directory",
            parentId: team.id,
            title: "Conversations",
            icon: null,
            config: null,
            linkTo: null
        });
        await db.insert(aclGrants).values({
            id: uuidv7(),
            containerId: team.id,
            subjectType: "user",
            subjectId: owner.id,
            level: "edit",
            createdBy: stranger.id
        });
        await auth.updateSettings(stranger.id, { defaultChatFolderId: conversations.id, memoryContainerId: null });

        const made = await memory.remember(stranger.id, "Is allergic to cats");
        expect(made.created).toBe(true);
        expect((await containers.get(stranger.id, made.containerId)).parentId).toBe(strangerRoot);
    });
});

describe("a conversation that outgrows the model is compacted, not truncated", () => {
    /** A transcript long enough to cross the budget, written straight into the tree. */
    async function longConversation(chatId: string, exchanges: number): Promise<void> {
        let parentId: string | null = null;
        for (let index = 0; index < exchanges; index += 1) {
            const userNodeId = uuidv7();
            await chats.appendUser(chatId, {
                authorId: owner.id,
                id: userNodeId,
                parentId,
                content: `Question ${index}. ${"and some more of what was said ".repeat(80)}`,
                context: []
            });
            const agentNodeId = uuidv7();
            await chats.appendAgent(chatId, {
                id: agentNodeId,
                parentId: userNodeId,
                content: `Answer ${index}. ${"and some more of what was answered ".repeat(80)}`,
                steps: [],
                status: "done",
                model: "scripted",
                error: null
            });
            parentId = agentNodeId;
        }
    }

    it("summarises the older half once, sends it instead, and keeps the transcript whole", async () => {
        const chat = await chats.create(owner.id, {});
        await longConversation(chat.containerId, 8);
        const before = (await chats.activePath(chat.containerId)).length;

        const provider = new ScriptedProvider();
        await turn(provider, chat.containerId, "and what did we decide?");

        // One summarisation, and the turn's own call is separate from it.
        expect(provider.summarisations).toHaveLength(1);
        const asked = provider.seen.at(-1)!;
        expect(asked.messages[0]!.content).toContain("Earlier in this conversation");
        expect(asked.messages[0]!.content).toContain("They were talking about the roof.");
        // What is sent is the tail, not the conversation: the system message, five kept messages and
        // the new prompt — against seventeen nodes on the path.
        expect(asked.messages.length).toBeLessThan(before);

        // Read through the service rather than out of a row: the summary is `chat@1`'s `meta` now.
        const state = await chats.ensure(owner.id, chat.containerId);
        expect(state.summary).toBe("They were talking about the roof.");
        expect(state.summaryThrough).not.toBeNull();

        // The transcript itself is untouched — compaction is about what is *sent*.
        const path = await chats.activePath(chat.containerId);
        expect(path.length).toBe(before + 2);
        expect(path[0]!.content).toContain("Question 0");
    });

    it("does not summarise again while the tail is short", async () => {
        const chat = await chats.create(owner.id, {});
        await longConversation(chat.containerId, 8);

        const first = new ScriptedProvider();
        await turn(first, chat.containerId, "first");
        expect(first.summarisations).toHaveLength(1);

        const second = new ScriptedProvider();
        await turn(second, chat.containerId, "second");
        expect(second.summarisations).toHaveLength(0);
        // And it still carries what was summarised.
        expect(systemOf(second)).toContain("They were talking about the roof.");
    });

    it("leaves a short conversation alone", async () => {
        const chat = await chats.create(owner.id, {});
        const provider = new ScriptedProvider();
        await turn(provider, chat.containerId, "just the one question");

        expect(provider.summarisations).toHaveLength(0);
        expect(systemOf(provider)).not.toContain("Earlier in this conversation");
        expect((await chats.ensure(owner.id, chat.containerId)).summary).toBeNull();
    });
});
