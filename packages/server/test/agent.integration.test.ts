import { and, eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatService } from "../src/agent/chats.js";
import { MockProvider } from "../src/agent/mock.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AgentTurns } from "../src/agent/turns.js";
import { ApprovalService } from "../src/agent/approvals.js";
import { InlineJobs } from "../src/jobs/queue.js";
import { buildRegistry, PullBudget, type OperationContext, type OperationDeps } from "../src/agent/operations/index.js";
import { skillsBlock } from "../src/agent/prompt.js";
import { allSkills } from "../src/agent/skills/index.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import { AuthService } from "../src/auth/service.js";
import type { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, chatTurns, containers as containerRows, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { AgentEvent, ApprovalRequest, ChatStep } from "@note/protocol";
import type { LlmProvider } from "../src/agent/provider.js";

/**
 * The agent against a real Postgres (ADR 0009).
 *
 * What is worth testing here is the **tree**, because it is where the interesting behaviour lives:
 * an edit hangs a sibling rather than overwriting, switching a pointer restores a whole conversation,
 * and a fork copies a prefix into a container of its own without touching the original. The model is
 * the mock provider — the loop's job is to run tools and store what came back, and a real model would
 * make the assertions about tool rounds untestable rather than more truthful.
 */
const prefix = `atest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let chats: ChatService;
let authService: AuthService;
let containers: ContainerService;
let runtime: AgentRuntime;
let turns: AgentTurns;
let turnJobs: InlineJobs;
let approvals: ApprovalService;
/** What `buildRegistry` needs, assembled once — these tests call the operations directly. */
let toolDeps: () => OperationDeps;

/** One turn's worth of context. Fresh per call here, since none of these tests is about a whole turn. */
function asUser(userId: string): OperationContext {
    return { userId, own: new Set<string>(), pulls: new PullBudget(8) };
}

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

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

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/**
 * Runs a whole turn and returns the events it emitted, in order.
 *
 * A turn is a job now (ADR 0009), so this starts one and waits for the row to go away rather than
 * awaiting a function that runs the whole conversation. `InlineJobs` runs a job the moment it is
 * enqueued, which is what makes that a wait of milliseconds here.
 */
async function turn(
    chatId: string,
    text: string,
    options: { parentId?: string | null; userId?: string } = {}
): Promise<{ events: AgentEvent[]; userNodeId: string; agentNodeId: string }> {
    const userNodeId = uuidv7();
    const agentNodeId = uuidv7();
    const events: AgentEvent[] = [];
    turns.onEvent = (_userId, _chatId, _nodeId, event) => events.push(event);
    await turns.send({
        userId: options.userId ?? owner.id,
        chatId,
        userNodeId,
        agentNodeId,
        parentId: options.parentId ?? null,
        text,
        context: []
    });
    await settled(turnJobs, chatId);
    turns.onEvent = () => {};
    return { events, userNodeId, agentNodeId };
}

/**
 * Waits for a chat to have no turn in flight.
 *
 * `jobs.idle()` alone is not enough once a turn can **park**: answering an approval resolves nothing
 * — it updates a row and enqueues the resume on the microtask after — so the queue can be idle a
 * moment *before* the work it is about to be given exists. Waiting for the outcome is the honest
 * version of the same wait.
 */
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

    const acl = new AclService(db);
    const types = new ContainerTypeRegistry(db, app.server.log);
    containers = app.server.containerService;
    authService = new AuthService(db, config, app.server.log);
    // The app's own, not a second one: the content writer that turns a message into a document is
    // attached to it (ADR 0009), and a service built here would quietly write no documents.
    chats = app.server.chats;
    toolDeps = () => ({
        db,
        acl,
        containers,
        types,
        projection: app.server.documentProjection,
        crdt: new CrdtService(db, app.server.log),
        search: app.server.searchService,
        content: app.server.contentWriter,
        text: app.server.textProjection,
        plugins: app.server.pluginRegistry,
        workflows: app.server.workflowAuthoring
    });
    runtime = new AgentRuntime({
        db,
        acl,
        containers,
        types,
        projection: app.server.documentProjection,
        crdt: new CrdtService(db, app.server.log),
        search: app.server.searchService,
        text: app.server.textProjection,
        plugins: app.server.pluginRegistry,
        memory: app.server.agentMemory,
        approvals: app.server.approvals,
        // The hub only fans out; nothing in these tests is watching a socket.
        sync: { publishServerUpdate: () => {} } as never,
        chats,
        provider: new MockProvider(),
        log: app.server.log
    });

    turnJobs = new InlineJobs(app.server.log);
    approvals = app.server.approvals;
    turns = new AgentTurns({
        db,
        chats,
        runtime,
        approvals,
        jobs: turnJobs,
        search: app.server.searchService,
        log: app.server.log
    });
    turns.register();

    for (const user of [owner, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    stranger.token = await login(stranger);
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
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

describe("a chat is a container", () => {
    it("puts a chat in its Chats folder and names it after the first prompt", async () => {
        const chat = await chats.create(owner.id, {});
        const container = await containers.get(owner.id, chat.containerId);
        expect(container.type).toBe("chat");
        expect(container.title).toBe("New chat");

        // Not the private root: a conversation per question would fill the top level of the sidebar.
        // An ordinary directory, made on first use and remembered as this user's default.
        const parent = await containers.get(owner.id, container.parentId!);
        expect(parent.title).toBe("Chats");
        expect(parent.type).toBe("directory");

        await turn(chat.containerId, "echo Remember the milk");

        const renamed = await containers.get(owner.id, chat.containerId);
        expect(renamed.title).toBe("echo Remember the milk");
    });

    /**
     * The first line is only the name while the first answer is written; then the model names the
     * conversation from both halves. The mock answers a structured request with the prompt's first
     * line, which is the provisional name again — so the model here is one that says something else.
     */
    describe("named by the model from its first exchange", () => {
        const titled = (said: string) =>
            new AgentRuntime({
                chats,
                log: app.server.log,
                provider: {
                    name: "mock",
                    models: async () => [],
                    defaultModel: () => "mock",
                    async *stream(request) {
                        expect(request.responseFormat?.name).toBe("chat_title");
                        expect(request.messages.at(-1)?.content).toContain("<reply>");
                        yield { type: "text", delta: JSON.stringify({ title: said }) };
                    }
                }
            } as unknown as ConstructorParameters<typeof AgentRuntime>[0]);
        const stateOf = (chatId: string, userNodeId: string) =>
            ({ chatId, userNodeId, model: "mock", answer: "Added milk to the list." }) as never;

        it("replaces the provisional name once the first answer settles", async () => {
            const chat = await chats.create(owner.id, {});
            const { userNodeId } = await turn(chat.containerId, "echo hey, quick one: remember the milk");
            await titled('"Milk reminder."').nameChat(stateOf(chat.containerId, userNodeId));
            expect((await containers.get(owner.id, chat.containerId)).title).toBe("Milk reminder");
        });

        it("leaves a name somebody chose, and names nothing after the first exchange", async () => {
            const chat = await chats.create(owner.id, {});
            const first = await turn(chat.containerId, "echo the first question");
            await containers.update(owner.id, chat.containerId, { title: "Mine" });
            await titled("Something else").nameChat(stateOf(chat.containerId, first.userNodeId));
            expect((await containers.get(owner.id, chat.containerId)).title).toBe("Mine");

            const other = await chats.create(owner.id, {});
            const opening = await turn(other.containerId, "echo opening");
            const later = await turn(other.containerId, "echo later", { parentId: opening.agentNodeId });
            await titled("Not this").nameChat(stateOf(other.containerId, later.userNodeId));
            expect((await containers.get(owner.id, other.containerId)).title).toBe("echo opening");
        });
    });

    it("puts it in the folder the user chose instead, when there is one", async () => {
        const somewhere = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "Conversations",
            icon: null,
            config: null,
            linkTo: null
        });
        await authService.updateSettings(owner.id, { defaultChatFolderId: somewhere.id });

        const chat = await chats.create(owner.id, {});
        const container = await containers.get(owner.id, chat.containerId);
        expect(container.parentId).toBe(somewhere.id);
    });

    it("makes a fresh folder when the chosen one has gone, rather than failing the chat", async () => {
        const doomed = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "Temporary",
            icon: null,
            config: null,
            linkTo: null
        });
        await authService.updateSettings(owner.id, { defaultChatFolderId: doomed.id });
        await containers.remove(owner.id, doomed.id);

        const chat = await chats.create(owner.id, {});
        const container = await containers.get(owner.id, chat.containerId);
        expect(container.parentId).not.toBe(doomed.id);
        // And the pointer follows, so the next chat does not make a second folder.
        expect((await authService.settingsOf(owner.id)).defaultChatFolderId).toBe(container.parentId);
    });

    it("adopts the Chats folder already in the tree rather than making a second one", async () => {
        // What a choice that never reached the server left behind: a Chats folder, and no pointer.
        const rootId = (await containers.ensureUserRoot(owner.id)).id;
        const chatsFolders = async () =>
            (await containers.children(owner.id, rootId, { limit: 500, includeDeleted: false })).items.filter(
                (item) => item.type === "directory" && item.title === "Chats"
            );
        const before = await chatsFolders();
        expect(before.length).toBeGreaterThan(0);
        await authService.updateSettings(owner.id, { defaultChatFolderId: null });

        const chat = await chats.create(owner.id, {});
        const parentId = (await containers.get(owner.id, chat.containerId)).parentId;

        expect(before.map((folder) => folder.id)).toContain(parentId);
        expect((await chatsFolders()).length).toBe(before.length);
        expect((await authService.settingsOf(owner.id)).defaultChatFolderId).toBe(parentId);
    });

    it("goes where the caller asked, whatever the preference says", async () => {
        const chosen = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "Preference",
            icon: null,
            config: null,
            linkTo: null
        });
        const asked = await containers.create(owner.id, {
            type: "directory",
            parentId: (await containers.ensureUserRoot(owner.id)).id,
            title: "Explicit",
            icon: null,
            config: null,
            linkTo: null
        });
        await authService.updateSettings(owner.id, { defaultChatFolderId: chosen.id });

        const chat = await chats.create(owner.id, { parentId: asked.id });
        expect((await containers.get(owner.id, chat.containerId)).parentId).toBe(asked.id);
    });

    it("refuses a chat somebody else owns", async () => {
        const chat = await chats.create(owner.id, {});
        await expect(chats.transcript(stranger.id, chat.containerId)).rejects.toThrow();
    });

    it("adopts a chat container created through the ordinary container API", async () => {
        // In a chats folder, because that is the only place the containment rules allow one.
        const home = await containers.get(owner.id, (await chats.create(owner.id, {})).containerId);
        const container = await containers.create(owner.id, {
            type: "chat",
            parentId: home.parentId!,
            title: "Made in the sidebar",
            icon: null,
            config: null,
            linkTo: null
        });
        const transcript = await chats.transcript(owner.id, container.id);
        expect(transcript.nodes).toEqual([]);
        expect(transcript.chat.containerId).toBe(container.id);
    });
});

describe("a turn", () => {
    it("streams, calls a tool and stores what it produced", async () => {
        const chat = await chats.create(owner.id, {});
        const { events, userNodeId, agentNodeId } = await turn(chat.containerId, "find the invoices");

        expect(events[0]?.kind).toBe("accepted");
        expect(events.some((event) => event.kind === "delta")).toBe(true);
        expect(events.some((event) => event.kind === "tool")).toBe(true);

        const settled = events.at(-1);
        expect(settled?.kind).toBe("done");

        const transcript = await chats.transcript(owner.id, chat.containerId);
        expect(transcript.nodes.map((node) => node.id)).toEqual([userNodeId, agentNodeId]);
        const answer = transcript.nodes.find((node) => node.id === agentNodeId)!;
        expect(answer.role).toBe("agent");
        expect(answer.content).toContain("mock provider");
        // The tool round is kept with the message: it is the record of how the answer was reached.
        expect(answer.steps.some((step) => step.kind === "tool" && step.tool === "search_containers")).toBe(true);
    });

    it("answers without tools when the model does not ask for any", async () => {
        const chat = await chats.create(owner.id, {});
        const { events, agentNodeId } = await turn(chat.containerId, "echo hello there");

        expect(events.some((event) => event.kind === "tool")).toBe(false);
        const node = await chats.node(chat.containerId, agentNodeId);
        expect(node?.content.trim()).toBe("hello there");
    });
});

describe("the message tree", () => {
    it("makes an edited prompt a sibling and switches the whole conversation with one pointer", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo first question");
        const second = await turn(chat.containerId, "echo second question", { parentId: first.agentNodeId });

        // Edit the *first* prompt: same parent (none), so it becomes a second root version.
        const edited = await turn(chat.containerId, "echo first question, reworded", { parentId: null });

        const path = await chats.activePath(chat.containerId);
        expect(path.map((node) => node.id)).toEqual([edited.userNodeId, edited.agentNodeId]);

        // Nothing was destroyed: switching back restores the original conversation, both turns of it.
        await chats.setActive(owner.id, chat.containerId, null, first.userNodeId);
        const restored = await chats.activePath(chat.containerId);
        expect(restored.map((node) => node.id)).toEqual([
            first.userNodeId,
            first.agentNodeId,
            second.userNodeId,
            second.agentNodeId
        ]);
    });

    it("refuses to point a branch at a message that is not its child", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo one");
        const second = await turn(chat.containerId, "echo two", { parentId: first.agentNodeId });
        await expect(chats.setActive(owner.id, chat.containerId, null, second.userNodeId)).rejects.toThrow();
    });

    it("forks into a new chat carrying the conversation down to that message", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo keep me");
        const second = await turn(chat.containerId, "echo leave me", { parentId: first.agentNodeId });

        const forked = await chats.fork(owner.id, chat.containerId, first.agentNodeId);
        expect(forked.containerId).not.toBe(chat.containerId);
        expect(forked.forkOf?.containerId).toBe(chat.containerId);
        expect(forked.forkOf?.at).toBe(first.agentNodeId);

        const path = await chats.activePath(forked.containerId);
        expect(path.map((node) => node.id)).toEqual([first.userNodeId, first.agentNodeId]);

        // The origin is untouched, and the fork's last inherited message is a leaf again.
        const origin = await chats.activePath(chat.containerId);
        expect(origin).toHaveLength(4);
        expect(origin.at(-1)?.id).toBe(second.agentNodeId);
        expect(path.at(-1)?.activeChildId).toBeNull();
    });

    it("carries on in the fork without disturbing the original", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo shared history");
        const forked = await chats.fork(owner.id, chat.containerId, first.agentNodeId);

        await turn(forked.containerId, "echo only in the fork", { parentId: first.agentNodeId });

        expect(await chats.activePath(forked.containerId)).toHaveLength(4);
        expect(await chats.activePath(chat.containerId)).toHaveLength(2);
    });
});

describe("a message is a document", () => {
    /** The documents under a chat, in tree order, with the message each one was written from. */
    async function documents(chatId: string): Promise<{ id: string; title: string; icon: string | null }[]> {
        const rows = await db
            .select({ id: containerRows.id, title: containerRows.title, icon: containerRows.icon })
            .from(containerRows)
            .where(and(eq(containerRows.parentId, chatId), eq(containerRows.type, "document")))
            .orderBy(containerRows.sortKey);
        return rows;
    }

    it("writes both halves of a turn, in the order they were said", async () => {
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo the first answer");

        const rows = await documents(chat.containerId);
        expect(rows.map((row) => row.title)).toEqual(["echo the first answer", "the first answer"]);
        // A question and an answer, told apart in the tree by their glyph and by nothing else.
        expect(rows.map((row) => row.icon)).toEqual(["message-square", "sparkles"]);
    });

    it("puts what was said inside it, as markdown a document can be read from", async () => {
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo something worth filing");
        const rows = await documents(chat.containerId);
        const answer = rows.at(-1)!;
        const projection = await app.server.textProjection.project(owner.id, answer.id);
        expect(projection.source).toBe("document");
        expect(projection.text).toContain("something worth filing");
    });

    it("names a message that is nothing but a table after its columns", async () => {
        // The pipes are an import format and the browser turns them into a table container the moment
        // the message lands (ADR 0001), so a page called `| Name | Diameter |` would be named after
        // syntax that is no longer in it.
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo something");
        const [prompt] = await documents(chat.containerId);
        expect(prompt?.title).toBe("echo something");

        const second = await chats.create(owner.id, {});
        await chats.appendUser(second.containerId, {
            authorId: owner.id,
            id: uuidv7(),
            parentId: null,
            content: "| Name | Diameter |\n| --- | --- |\n| Earth | 12,742 km |",
            context: []
        });
        expect((await documents(second.containerId)).at(-1)?.title).toBe("Name, Diameter");
    });

    it("prefers a heading the answer gave itself", async () => {
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo ## Deployment checklist");
        expect((await documents(chat.containerId)).at(-1)?.title).toBe("Deployment checklist");
    });

    it("writes each message once, however many times the chat is reconciled", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo once only");
        await chats.setActive(owner.id, chat.containerId, null, first.userNodeId);
        await chats.setActive(owner.id, chat.containerId, null, first.userNodeId);
        expect(await documents(chat.containerId)).toHaveLength(2);
    });

    it("keeps the documents of a version that was switched away from", async () => {
        // They are documents by then, and a document may have been edited, filed or embedded. Nothing
        // the platform wrote for somebody is taken away because they pressed "ask again" (ADR 0009).
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo the first attempt");
        await turn(chat.containerId, "echo a reworded question", { parentId: null });
        expect((await documents(chat.containerId)).map((row) => row.title)).toEqual([
            "echo the first attempt",
            "the first attempt",
            "echo a reworded question",
            "a reworded question"
        ]);
    });

    it("gives a fork its own copies, without touching the chat it came from", async () => {
        const chat = await chats.create(owner.id, {});
        const first = await turn(chat.containerId, "echo shared history");
        const before = await documents(chat.containerId);

        const forked = await chats.fork(owner.id, chat.containerId, first.agentNodeId);
        const copies = await documents(forked.containerId);
        expect(copies.map((row) => row.title)).toEqual(["echo shared history", "shared history"]);
        // Different containers, so filing the fork's copy does not reach into the original.
        expect(copies.map((row) => row.id)).not.toEqual(before.map((row) => row.id));
        expect(await documents(chat.containerId)).toHaveLength(2);
    });

    it("goes with the conversation when the conversation goes", async () => {
        const chat = await chats.create(owner.id, {});
        await turn(chat.containerId, "echo throwaway");
        const [row] = await documents(chat.containerId);
        await containers.remove(owner.id, chat.containerId);
        const [after] = await db
            .select({ deletedAt: containerRows.deletedAt })
            .from(containerRows)
            .where(eq(containerRows.id, row!.id));
        expect(after?.deletedAt).not.toBeNull();
    });
});

describe("the tools", () => {
    it("act as the user: a chat cannot read what its owner cannot", async () => {
        const strangerRoot = await containers.ensureUserRoot(stranger.id);
        const secret = await containers.create(stranger.id, {
            type: "directory",
            parentId: strangerRoot.id,
            title: "Nothing to see",
            icon: null,
            config: null
        });

        const chat = await chats.create(owner.id, {});
        const { agentNodeId } = await turn(chat.containerId, "find something");
        const node = await chats.node(chat.containerId, agentNodeId);
        // The mock always searches; the point is that the stranger's container is not among the hits.
        const results = node!.steps.filter((step) => step.kind === "tool").map((step) => step.detail);
        expect(results.join("\n")).not.toContain(secret.id);
    });

    /**
     * The top level used to be the one place the agent could not go: every tool wanted a container
     * id, and the roots have no parent to be listed from. Asked to create a document "on the root
     * level" it guessed `""`, then `"root"`, was told twice that an id must be a uuid, and gave up.
     */
    it("lists the roots when asked for children without an id", async () => {
        const registry = await buildRegistry(toolDeps());
        const list = registry.get("list_children")!;
        const root = await containers.ensureUserRoot(owner.id);

        for (const args of [{}, { containerId: "" }]) {
            const outcome = await list.run(asUser(owner.id), args);
            expect(outcome.detail).toContain(root.id);
            expect(outcome.detail).toContain("the user's own root");
        }
        // An id that is merely wrong is still an error: silently listing the roots for "root" would
        // teach the model that invented ids work.
        await expect(list.run(asUser(owner.id), { containerId: "root" })).rejects.toThrow(/uuid/i);
        expect(list.args.required).toEqual([]);
    });

    it("walks a subtree in one call, and reads a directory as what is inside it", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Walkable",
            icon: null,
            config: null
        });
        const child = await containers.create(owner.id, {
            type: "document",
            parentId: folder.id,
            title: "Deep note",
            icon: null,
            config: null
        });

        const registry = await buildRegistry(toolDeps());
        const list = registry.get("list_children")!;
        const read = registry.get("read_container")!;

        const shallow = await list.run(asUser(owner.id), { containerId: root.id });
        expect(shallow.detail).toContain(folder.id);
        expect(shallow.detail).not.toContain(child.id);

        const deep = await list.run(asUser(owner.id), { containerId: root.id, depth: 2 });
        expect(deep.detail).toContain(child.id);

        // A directory has no text and never will; its content is its children, and reading one used
        // to answer "no text came back for it" — true, useless, and the end of the walk.
        const inside = await read.run(asUser(owner.id), { containerId: folder.id });
        expect(inside.detail).toContain(child.id);
        expect(inside.detail).not.toContain("no text came back");

        /*
         * **Every row says when it last changed**, which is the difference between "the most recent
         * message in my inbox" costing one call and costing fifteen. Without it a listing gives no
         * order, so the only way to find the newest of seven things was to open all seven and then
         * ask `container_info` about all seven — measured on 2026-08-24, and the turn ran out before
         * it wrote anything. To the minute: it sorts lexically and seconds answer nothing.
         */
        const stamp = child.updatedAt.slice(0, 16);
        expect(shallow.detail).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z/);
        expect(deep.detail).toContain(`${stamp}Z`);
        expect((deep.value as { items: { updatedAt?: string }[] }).items[0]?.updatedAt).toBeDefined();
    });

    /**
     * The regression this suite did not have (2026-08-19). `readText` tested `type === "document"`
     * and fell through to the search index for everything else — where `SearchService` had made the
     * same mistake, so the fallback held a title. Six types declare `document@1`; five of them were
     * unreadable, which is why "summarise this thread" answered from subject lines, a wiki
     * "mirrored locally for agent access" produced a list of page names, and the agent could not read back a
     * draft it had just written.
     *
     * The container is inserted rather than created, as the search suite does: a `mail-message` may
     * only live under a thread or a folder, and building an account to hold one would make this a
     * test about containment. Skipped where the plugin that declares the type is not installed.
     */
    it("reads every `document@1` type, not only `document`", async ({ skip }) => {
        const descriptor = (await app.server.containerTypes.ready()).get("mail-message");
        if (descriptor?.crdtSchema !== "document@1") {
            skip("the mail plugin is not installed in this database, so there is no mirrored type to read");
        }

        const root = await containers.ensureUserRoot(owner.id);
        const messageId = uuidv7();
        await db.insert(containerRows).values({
            id: messageId,
            type: "mail-message",
            pluginId: "dev.note.mail",
            parentId: root.id,
            rootId: root.id,
            sortKey: "a9",
            title: "Re: the quarterly numbers",
            ownerId: owner.id
        });
        await app.server.contentWriter.apply(messageId, "Hello,\n\nthe figures are attached. — Ada", "replace");

        const registry = await buildRegistry(toolDeps());
        const read = registry.get("read_container")!;
        const outcome = await read.run(asUser(owner.id), { containerId: messageId });

        expect(outcome.detail).toContain("the figures are attached");
        expect(outcome.detail).not.toContain("no text came back");
    });

    /**
     * **Empty is not unreadable**, and both used to come back as the same sentence.
     *
     * A projection whose `source` is anything but `title` is one somebody answered — the document was
     * read, the plugin's service replied — so a blank answer means the container is blank. Told
     * instead that its type publishes no text and that its service may be down, a model goes looking
     * for the door it has already opened: measured on 2026-08-24, one read an empty draft, was told
     * exactly that, and spent three more calls hunting for another way in before giving up and
     * writing the recipient into the message body.
     */
    it("tells an empty container apart from one it cannot read", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const blank = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Nothing written yet",
            icon: null,
            config: null
        });

        const registry = await buildRegistry(toolDeps());
        const outcome = await registry.get("read_container")!.run(asUser(owner.id), { containerId: blank.id });

        expect(outcome.detail).toContain("there is nothing in it yet");
        expect(outcome.detail).not.toContain("no text came back");
        expect(outcome.detail).not.toContain("service may be down");
    });

    /**
     * ADR 0159. The reported failure: asked to change an embed's mode, the agent "can't see the embed
     * syntax in the read output" — `read_container` is the plain-text projection — and its only way to
     * change a line was to rewrite the whole page from that text.
     */
    it("reads a document's source with its embeds named, and changes one line of it in place", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const target = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Packing list",
            icon: null,
            config: null
        });
        const page = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Trip",
            icon: null,
            config: null
        });
        const source = `# Trip\n\nSee below.\n\n!embed[${target.id}]{mode=link}\n\n- tent\n- stove`;
        await app.server.contentWriter.apply(page.id, source, "replace");
        const registry = await buildRegistry(toolDeps());

        const plain = await registry.get("read_container")!.run(asUser(owner.id), { containerId: page.id });
        expect(plain.detail, "the text projection has no embed in it").not.toContain("!embed[");
        expect(plain.detail, "and says where the source is").toContain("read_document");

        const read = await registry.get("read_document")!.run(asUser(owner.id), { containerId: page.id });
        expect(read.detail).toContain(`5│ !embed[${target.id}]{mode=link}`);
        expect(read.detail).toContain(`line 5: !embed[${target.id}]{mode=link} — "Packing list" (document)`);

        const edited = await registry.get("edit_document")!.run(asUser(owner.id), {
            containerId: page.id,
            edits: [{ find: "{mode=link}", replace: "{mode=embed}" }]
        });
        expect(edited.detail).toContain(`5│ !embed[${target.id}]{mode=embed}`);
        const stored = async (): Promise<string> =>
            (await toolDeps().crdt.document(page.id, "content")).getText("content").toString();
        expect(await stored()).toBe(source.replace("{mode=link}", "{mode=embed}"));

        // Ambiguous, and nothing changes.
        await expect(
            registry.get("edit_document")!.run(asUser(owner.id), {
                containerId: page.id,
                edits: [
                    { find: "See below.", replace: "Everything:" },
                    { find: "- ", replace: "* " }
                ]
            })
        ).rejects.toThrow(/Edit 2 of 2: the text to find occurs 2 times/);
        expect(await stored()).toContain("See below.");
    });

    /**
     * **Whose assistant wrote it, on the frame that carries the bytes** (ADR 0084).
     *
     * A window may take back an edit the assistant made into a document it has open, and it may take
     * back only that: a plugin service mirroring a mail message and a colleague's assistant are
     * somebody else's writes. Nothing here is stored — the marker is a label on one frame, read as it
     * arrives and forgotten — which is what keeps undo a per-peer feature with no server state.
     */
    it("says whose assistant wrote an edit, on the frame that carries it", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const doc = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Whose write",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());
        const hub = app.server.syncHub as unknown as {
            publishServerUpdate: (id: string, kind: string, payload: Uint8Array, assistantFor?: string) => void;
        };
        const original = hub.publishServerUpdate.bind(hub);
        const published: (string | undefined)[] = [];
        hub.publishServerUpdate = (id, kind, payload, assistantFor) => {
            if (id === doc.id) {
                published.push(assistantFor);
            }
            original(id, kind, payload, assistantFor);
        };
        try {
            await registry.get("edit_container")!.run(asUser(owner.id), {
                containerId: doc.id,
                fields: { content: "A line the assistant wrote." }
            });
            await registry.get("edit_document")!.run(asUser(owner.id), {
                containerId: doc.id,
                edits: [{ find: "A line", replace: "The line" }]
            });
            // The same writer, for a plugin service filling a container it mirrored: nobody's undo.
            await app.server.contentWriter.apply(doc.id, "Mirrored.", "replace");
        } finally {
            hub.publishServerUpdate = original;
        }

        expect(published).toEqual([owner.id, owner.id, undefined]);
    });

    // A reference is an ordinary thing to write into a page, and for one day it was not: ADR 0159 had
    // `create_container` rewrite one as a markdown link and `edit_document` refuse to introduce one.
    // ADR 0176 puts the badge back in the editor, so the agent may write what a person can drop.
    it("writes a reference into a document as it was given, and edits one in", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const target = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Gear [2026]",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());
        const made = await registry.get("create_container")!.run(asUser(owner.id), {
            parentId: root.id,
            type: "document",
            title: "Chips, not links",
            fields: { content: `See !embed[${target.id}]{mode=link} first.` }
        });
        const pageId = (made.value as { containerId: string }).containerId;
        const stored = async (): Promise<string> =>
            (await toolDeps().crdt.document(pageId, "content")).getText("content").toString();
        expect(await stored()).toBe(`See !embed[${target.id}]{mode=link} first.`);

        // And the other direction, which is the edit ADR 0159 refused: an embed turned into a badge
        // without either string being an embed on its own.
        await registry.get("edit_document")!.run(asUser(owner.id), {
            containerId: pageId,
            edits: [{ find: "{mode=link}", replace: "{mode=embed}" }]
        });
        expect(await stored()).toBe(`See !embed[${target.id}]{mode=embed} first.`);
    });

    it("refuses to edit a document the user may only read", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const page = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Not yours to change",
            icon: null,
            config: null
        });
        await app.server.contentWriter.apply(page.id, "Keep this.", "replace");
        const registry = await buildRegistry(toolDeps());
        await expect(
            registry.get("edit_document")!.run(asUser(stranger.id), {
                containerId: page.id,
                edits: [{ find: "Keep", replace: "Lose" }]
            })
        ).rejects.toThrow();
    });
});

/**
 * The operations Milestone 10 added, and the classes they resolve to (ADR 0035).
 *
 * These run against the real container service, because what is being checked is that the escalation
 * table is about *the tree* and not about the arguments: "did the agent make this container" is a
 * question with an answer only the turn's own context has, and getting it from anywhere else is the
 * failure mode worth a test.
 */
describe("building a workflow", () => {
    /**
     * ADR 0057, from the caller's side. The graph itself is `workflows.integration.test.ts`; what is
     * asserted here is the pair of operations — that the catalogue is legible as a list of steps with
     * their ports, and that writing into something that is not a workflow says so rather than
     * mangling it.
     */
    it("lists the steps with the ports each one takes and gives", async () => {
        const registry = await buildRegistry(toolDeps());
        const steps = registry.get("list_workflow_steps")!;

        const outcome = await steps.run(asUser(owner.id), { q: "create container" });

        expect(outcome.detail).toContain("operate:create_container");
        // `set:` is what the caller cannot otherwise learn — an operation step has nothing to set,
        // and `analyze` has a `schema` that decides what its own output ports are.
        expect(outcome.detail).not.toContain("set: operation");
        // The ports, in the form a wire needs: a name, whether it is required, and its type.
        expect(outcome.detail).toMatch(/parentId\* \(container\)/);
        expect(outcome.detail).toMatch(/out:.*containerId \(container\)/);
        // A read, so it never asks.
        expect(steps.risk).toBe("read");

        const model = await steps.run(asUser(owner.id), { q: "ask a model" });
        expect(model.detail).toContain("set: prompt, model, schema");
    });

    it("does not report the title as ignored when it was used", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const registry = await buildRegistry(toolDeps());
        const create = registry.get("create_container")!;

        const outcome = await create.run(asUser(owner.id), {
            parentId: root.id,
            type: "workflow",
            title: "Named on purpose"
        });

        expect(outcome.detail).toContain("Named on purpose");
        // The platform's own types declare no create schema, so the filter dropped `title` into the
        // ignored list — about the container it had just named. A model reading that cannot tell it
        // from a refusal, and one answered it by creating the container a second time.
        expect(outcome.detail).not.toContain("ignored");
    });

    it("refuses to write a graph into something that is not a workflow", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const document = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Not a workflow",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());
        const write = registry.get("write_workflow")!;

        await expect(
            write.run(asUser(owner.id), {
                containerId: document.id,
                steps: [{ id: "one", step: "trigger:manual" }]
            })
        ).rejects.toThrow(/is a document, not a workflow/);
    });

    it("writes the steps it is given and reports what is still missing", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const workflow = await containers.create(owner.id, {
            type: "workflow",
            parentId: root.id,
            title: "Built by the assistant",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());
        const write = registry.get("write_workflow")!;

        const outcome = await write.run(asUser(owner.id), {
            containerId: workflow.id,
            steps: [
                { id: "start", step: "trigger:manual" },
                { id: "tell", step: "notify", config: { title: "Done" } }
            ],
            wires: [{ from: "start", fromPort: "done", to: "tell", toPort: "after" }]
        });

        expect(outcome.summary).toContain("2 steps and 1 wire");
        expect((outcome.value as { steps: number; wires: number }).steps).toBe(2);
        expect(write.risk).toBe("write");
    });

    /**
     * ADR 0057. `write_workflow` used to say "read it first" and there was nothing that
     * could: the text projection is prose, so the wiring and the constants came back as nothing and a
     * caller changing one step deleted the rest of the graph by writing it out of the paraphrase.
     *
     * What is asserted is the round trip, because that is what the operation is *for*: what comes out
     * of the read goes into the write unchanged and the graph is the same afterwards.
     */
    it("reads a graph back in the shape a write takes, bindings and all", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const workflow = await containers.create(owner.id, {
            type: "workflow",
            parentId: root.id,
            title: "Worth keeping",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());
        const write = registry.get("write_workflow")!;
        const read = registry.get("read_workflow")!;

        await write.run(asUser(owner.id), {
            containerId: workflow.id,
            steps: [
                { id: "start", step: "trigger:manual" },
                { id: "pick", step: "branch", label: "Urgent?", config: { condition: 'value == "urgent"' } },
                { id: "tell", step: "notify", config: { bindings: { icon: "flame", color: "red" } } }
            ],
            wires: [
                { from: "start", fromPort: "done", to: "pick", toPort: "after" },
                { from: "pick", fromPort: "then", to: "tell", toPort: "title" }
            ]
        });

        const outcome = await read.run(asUser(owner.id), { containerId: workflow.id });
        const graph = outcome.value as {
            enabled: boolean;
            steps: { id: string; step: string; label?: string; config: Record<string, unknown> }[];
            wires: { from: string; fromPort: string; to: string; toPort: string }[];
        };

        expect(read.risk).toBe("read");
        // The step ids are the ones a write takes, not the kinds they are stored as. In the document's
        // own order, which is not the order they were written in and is not a promise either way.
        expect(Object.fromEntries(graph.steps.map((step) => [step.id, step.step]))).toEqual({
            start: "trigger:manual",
            pick: "branch",
            tell: "notify"
        });
        // The two things prose loses: what a port is bound to, and which port a wire lands on.
        expect(graph.steps.find((step) => step.id === "tell")!.config.bindings).toEqual({
            icon: "flame",
            color: "red"
        });
        expect(graph.wires).toContainEqual({ from: "pick", fromPort: "then", to: "tell", toPort: "title" });
        expect(graph.steps.find((step) => step.id === "pick")!.label).toBe("Urgent?");
        // `trigger` is the step's identity and `step` already says it, so it is not repeated in config.
        expect(graph.steps.find((step) => step.id === "start")!.config).not.toHaveProperty("trigger");

        // And back in, unchanged: the round trip is the whole point.
        await write.run(asUser(owner.id), { containerId: workflow.id, steps: graph.steps, wires: graph.wires });
        const again = await read.run(asUser(owner.id), { containerId: workflow.id });
        expect((again.value as { steps: unknown; wires: unknown }).steps).toEqual(graph.steps);
        expect((again.value as { steps: unknown; wires: unknown }).wires).toEqual(graph.wires);
    });

    it("refuses to read a graph out of something that is not a workflow", async () => {
        const root = await containers.ensureUserRoot(owner.id);
        const document = await containers.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "Not a workflow",
            icon: null,
            config: null
        });
        const registry = await buildRegistry(toolDeps());

        await expect(
            registry.get("read_workflow")!.run(asUser(owner.id), { containerId: document.id })
        ).rejects.toThrow(/is a document, not a workflow/);
    });

    /**
     * ADR 0057's other half. The expression language was documented in the properties panel and
     * nowhere a caller without a browser could reach, so a model could see two worked examples and
     * had to guess at everything else.
     */
    it("prints the expression language with the steps that are written in it", async () => {
        const registry = await buildRegistry(toolDeps());
        const steps = registry.get("list_workflow_steps")!;

        const branch = await steps.run(asUser(owner.id), { q: "branch" });
        expect(branch.detail).toContain("contains(a, b)");
        expect(branch.detail).toContain("if(test, then, else)");
        // The scope rule, which is the mistake the planner keeps having to report afterwards.
        expect(branch.detail).toContain("that step's own input ports");

        // Not with every answer: a listing of container operations is not about expressions.
        const unrelated = await steps.run(asUser(owner.id), { q: "create container" });
        expect(unrelated.detail).not.toContain("if(test, then, else)");
    });
});

describe("looking up how to do something", () => {
    /**
     * ADR 0057, against a real instance: the index is assembled from what is **installed here**, and
     * the body is behind a call rather than in the system message.
     *
     * The plugins the integration app boots with are what this asserts over, which is the point — a
     * skill index built from a fixture would not notice a plugin whose manifest stopped parsing.
     */
    it("lists what is installed, one line each, and no bodies", async () => {
        const skills = await allSkills(app.server.pluginRegistry);
        const block = skillsBlock(skills);

        const workflow = skills.find((skill) => skill.id === "note.core/build-a-workflow")!;
        expect(workflow).toBeDefined();
        expect(block).toContain("note.core/build-a-workflow");
        expect(block).toContain(workflow.description);
        // The whole reason the two paragraphs left `instructions`: a body is not sent until it is
        // asked for. A regression here is silent and doubles the cost of every conversation.
        expect(block).not.toContain("transform:fields");
        expect(block.length).toBeLessThan(4000);
    });

    it("hands over the page, attributed, when it is asked for", async () => {
        const registry = await buildRegistry(toolDeps());
        const read = registry.get("read_skill")!;

        const outcome = await read.run(asUser(owner.id), { id: "note.core/build-a-workflow" });

        expect(read.risk).toBe("read");
        expect(outcome.summary).toContain("Build a workflow");
        expect(outcome.detail).toContain("from Note");
        // The thing a skill must never be able to change, said where the model reads it.
        expect(outcome.detail).toContain("not what you are allowed to do");
        expect(outcome.detail).toContain("config.bindings");
    });

    it("takes the name without the namespace, rather than spending a round on a prefix", async () => {
        const registry = await buildRegistry(toolDeps());
        const read = registry.get("read_skill")!;

        const outcome = await read.run(asUser(owner.id), { id: "build-a-workflow" });
        expect(outcome.summary).toContain("Build a workflow");
    });

    it("suggests something for a name that does not exist", async () => {
        const registry = await buildRegistry(toolDeps());
        const read = registry.get("read_skill")!;

        await expect(read.run(asUser(owner.id), { id: "make-a-workflow" })).rejects.toThrow(
            /no skill called .*build-a-workflow/s
        );
    });
});

describe("changing the tree", () => {
    it("keeps tidying its own output ordinary, and rearranging somebody else's not", async () => {
        const registry = await buildRegistry(toolDeps());
        const root = await containers.ensureUserRoot(owner.id);
        const create = registry.get("create_container")!;
        const rename = registry.get("rename_container")!;
        const ctx = asUser(owner.id);

        const made = await create.run(ctx, { parentId: root.id, type: "directory", title: "Working notes" });
        const madeId = (made.value as { containerId: string }).containerId;
        // The agent made it in this conversation, so renaming it is what auto mode is for.
        expect(await registry.riskOf(rename, ctx, { containerId: madeId, title: "Notes" })).toBe("write");

        const theirs = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Somebody else's folder",
            icon: null,
            config: null,
            linkTo: null
        });
        // The same operation, the same user, the same permission — and a different class, because
        // the container is not the agent's own. Hard to notice and hard to undo is the whole rule.
        expect(await registry.riskOf(rename, ctx, { containerId: theirs.id, title: "Renamed" })).toBe("confirm");
    });

    it("does not name a container the person may not read in the sentence they approve", async () => {
        const registry = await buildRegistry(toolDeps());
        const strangerRoot = await containers.ensureUserRoot(stranger.id);
        const secret = await containers.create(stranger.id, {
            type: "directory",
            parentId: strangerRoot.id,
            title: "Salary negotiations",
            icon: null,
            config: null,
            linkTo: null
        });
        const ctx = asUser(owner.id);
        // The model may name any id it likes; the sentence is read as the person who approves it.
        for (const name of ["delete_container", "rename_container", "copy_container"]) {
            const sentence = await registry.get(name)!.describe!(ctx, { containerId: secret.id, title: "x" });
            expect(sentence).not.toContain("Salary");
        }
    });

    it("trashes and restores, and delete always asks", async () => {
        const registry = await buildRegistry(toolDeps());
        const root = await containers.ensureUserRoot(owner.id);
        const ctx = asUser(owner.id);
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Temporary",
            icon: null,
            config: null,
            linkTo: null
        });

        const remove = registry.get("delete_container")!;
        // `confirm` whatever the context says, including for a container the agent made itself:
        // there is no `classify` here to raise or lower, which is the point of the class.
        expect(await registry.riskOf(remove, ctx, { containerId: folder.id })).toBe("confirm");
        // And the sentence the user is shown names the container rather than the operation.
        expect(await remove.describe!(ctx, { containerId: folder.id })).toContain("Temporary");

        await remove.run(ctx, { containerId: folder.id });
        // Soft: the row is still there and still readable by id, which is what makes restoring it a
        // pointer flip rather than an undelete. What changed is that nothing lists it.
        expect((await containers.get(owner.id, folder.id)).deletedAt).not.toBeNull();

        await registry.get("restore_container")!.run(ctx, { containerId: folder.id });
        const restored = await containers.get(owner.id, folder.id);
        expect(restored.deletedAt).toBeNull();
        expect(restored.title).toBe("Temporary");
    });

    it("creates a container with its type's own fields, and only those", async () => {
        const registry = await buildRegistry(toolDeps());
        const root = await containers.ensureUserRoot(owner.id);
        const create = registry.get("create_container")!;

        const outcome = await create.run(asUser(owner.id), {
            parentId: root.id,
            type: "directory",
            title: "Reports",
            // `directory` declares no create schema of its own, so nothing but the title survives —
            // and the outcome says which arguments it ignored rather than silently succeeding.
            fields: { colour: "red" }
        });
        const created = await containers.get(owner.id, (outcome.value as { containerId: string }).containerId);
        expect(created.title).toBe("Reports");
        expect(created.config ?? {}).toEqual({});
        expect(outcome.detail).toContain("A directory has no field called colour");
    });

    /**
     * The other half of "and only those": a field the type *does* declare, given something that is
     * not of its kind. `coerce` returned undefined and the loop moved on, so this was reported by
     * nothing at all — which is how a draft the assistant addressed to somebody came back addressed
     * to nobody, with `create_container` saying it had worked (measured 2026-08-24).
     */
    it("says which declared field it could not use, and what kind it wanted", async ({ skip }) => {
        const descriptor = (await app.server.containerTypes.ready()).get("mail-draft");
        if (!descriptor?.agentSchema?.create) {
            skip("the mail plugin is not installed in this database");
        }

        const registry = await buildRegistry(toolDeps());
        const root = await containers.ensureUserRoot(owner.id);
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Not a mail folder",
            icon: null,
            config: null
        });

        // A draft does not go in a directory, and being told so must name the places it does go.
        await expect(
            registry.get("create_container")!.run(asUser(owner.id), {
                parentId: folder.id,
                type: "mail-draft",
                title: "Quarterly numbers",
                fields: { to: ["bob@example.test"] }
            })
        ).rejects.toThrow(/mail-thread, mail-folder/);
    });

    it("refuses a plugin verb the manifests classify as never, as an outcome rather than a throw", async () => {
        const registry = await buildRegistry(toolDeps());
        const invoke = registry.get("invoke_capability")!;
        const root = await containers.ensureUserRoot(owner.id);
        // The name is not in the offered list at all, which is what `never` means — but a model can
        // produce any string, and `invoke_capability` takes one as an argument. That is the hole this
        // closes: the gate resolves the class from the manifest before anything is called.
        expect(registry.offered().map((entry) => entry.name)).toContain("invoke_capability");
        expect(invoke.description).not.toContain("contacts.sendInvitation");
        // With no container of a type that declares it, the answer is a refusal that lists what does
        // exist — never a call.
        await expect(
            invoke.run(asUser(owner.id), { containerId: root.id, capability: "contacts.sendInvitation" })
        ).rejects.toThrow(/No capability called/);
    });
});

/**
 * Stopping on a person (ADR 0035).
 *
 * The gate is a table — four classes, two modes — and what these check is that it is *the same* table
 * from both ends: that `ask` mode stops a `write`, that `auto` mode does not, that `confirm` stops
 * both, and that the one difference between the last two classes ("stop asking") is offered to
 * exactly one of them.
 *
 * A scripted provider rather than the mock, because the mock only ever searches: what is under test
 * needs a turn that reaches for something that changes the tree, on demand.
 */
describe("stopping on a person", () => {
    /** A provider that calls one operation, then answers from whatever came back. */
    class ScriptedProvider implements LlmProvider {
        readonly name = "mock" as const;
        constructor(
            private readonly tool: string,
            private readonly args: Record<string, unknown>
        ) {}
        defaultModel(): string {
            return "mock";
        }
        async models() {
            return [{ id: "mock", label: "Mock", isDefault: true }];
        }
        async *stream(request: { messages: { role: string; content: string }[]; tools: { name: string }[] }) {
            const done = request.messages.some((message) => message.role === "tool");
            if (!done && request.tools.length > 0) {
                yield {
                    type: "toolCalls" as const,
                    calls: [{ id: "call_1", name: this.tool, arguments: JSON.stringify(this.args) }]
                };
                return;
            }
            yield { type: "text" as const, delta: "done" };
        }
    }

    /**
     * One scripted turn, carried the way the server carries one (ADR 0009): a row, a job, and a park.
     *
     * The approval service is its **own instance** rather than `app.server.approvals`, and that is
     * load-bearing: the app has a resumer of its own registered on its instance, and it would happily
     * pick this turn's row up and finish it with the mock provider instead of the scripted one. Two
     * instances over one table is exactly the arrangement the durable design makes safe.
     */
    async function runWith(
        provider: LlmProvider,
        chatId: string,
        onRequest?: (request: ApprovalRequest, approvals: ApprovalService) => void | Promise<void>
    ): Promise<ChatStep[]> {
        const approvals = new ApprovalService(db, app.server.log);
        const scripted = new AgentRuntime({
            db,
            acl: app.server.aclService,
            containers,
            types: app.server.containerTypes,
            projection: app.server.documentProjection,
            crdt: new CrdtService(db, app.server.log),
            search: app.server.searchService,
            text: app.server.textProjection,
            plugins: app.server.pluginRegistry,
            memory: app.server.agentMemory,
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
            runtime: scripted,
            approvals,
            jobs,
            search: app.server.searchService,
            log: app.server.log
        });
        turns.register();
        approvals.onSettled(async (approval) => {
            await turns.onApprovalAnswered(approval.id);
        });

        const steps: ChatStep[] = [];
        // The answer comes from outside the turn, because the turn is not there to receive it: it has
        // parked and given its worker back. That is the whole shape of this feature.
        approvals.onRequested = (_userId, request) => {
            void Promise.resolve(onRequest?.(request, approvals));
        };
        turns.onEvent = (_userId, _chatId, _nodeId, event) => {
            if (event.kind === "done" || event.kind === "error") {
                steps.push(...event.node.steps);
            }
        };

        await turns.send({
            userId: owner.id,
            chatId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "do the thing",
            context: []
        });
        // Not `jobs.idle()`: the turn parks, and the answer that unparks it is given from outside —
        // so the queue is idle for a moment before the work that finishes the turn exists.
        await settled(jobs, chatId);
        return steps;
    }

    it("asks before a write in ask mode, and a refusal is an answer rather than a crash", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        const root = await containers.ensureUserRoot(owner.id);
        let asked: ApprovalRequest | undefined;

        const steps = await runWith(
            new ScriptedProvider("create_container", { parentId: root.id, type: "directory", title: "Asked for" }),
            chat.containerId,
            async (request, approvals) => {
                asked = request;
                await approvals.answer(owner.id, request.id, "reject");
            }
        );

        expect(asked?.tool).toBe("create_container");
        expect(asked?.risk).toBe("write");
        // A `write` is the one class where "stop asking" is offered at all.
        expect(asked?.stickable).toBe(true);
        expect(asked?.question).toContain("Asked for");

        const tool = steps.find((step) => step.kind === "tool");
        expect(tool).toMatchObject({ state: "error", summary: "declined" });
        // The turn *settled*. A refusal that threw would end the conversation at the one moment the
        // person is present and engaged.
        const children = await containers.children(owner.id, root.id, { limit: 200, includeDeleted: false });
        expect(children.items.map((child) => child.title)).not.toContain("Asked for");
    });

    it("does not ask before a write in auto mode", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const root = await containers.ensureUserRoot(owner.id);
        let asked = false;

        const steps = await runWith(
            new ScriptedProvider("create_container", { parentId: root.id, type: "directory", title: "Just made" }),
            chat.containerId,
            () => {
                asked = true;
            }
        );

        expect(asked).toBe(false);
        expect(steps.find((step) => step.kind === "tool")).toMatchObject({ state: "done", risk: "write" });
    });

    it("asks before a delete even in auto mode, and does not offer to stop asking", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const root = await containers.ensureUserRoot(owner.id);
        const doomed = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Doomed",
            icon: null,
            config: null,
            linkTo: null
        });
        let asked: ApprovalRequest | undefined;

        await runWith(
            new ScriptedProvider("delete_container", { containerId: doomed.id }),
            chat.containerId,
            async (request, approvals) => {
                asked = request;
                await approvals.answer(owner.id, request.id, "approve");
            }
        );

        expect(asked?.risk).toBe("confirm");
        // The whole difference between `confirm` and `write`: no button that would erase the class.
        expect(asked?.stickable).toBe(false);
        expect((await containers.get(owner.id, doomed.id)).deletedAt).not.toBeNull();
    });

    it("stops asking about one operation in one conversation once told to", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        const root = await containers.ensureUserRoot(owner.id);
        let asks = 0;

        for (const title of ["First", "Second"]) {
            await runWith(
                new ScriptedProvider("create_container", { parentId: root.id, type: "directory", title }),
                chat.containerId,
                async (request, approvals) => {
                    asks += 1;
                    await approvals.answer(owner.id, request.id, "approveAlways");
                }
            );
        }

        // Asked once, granted for the conversation, and the second call went straight through.
        expect(asks).toBe(1);
        expect(await app.server.approvals.granted(chat.containerId, owner.id, "create_container")).toBe(true);
        // And it is a grant for *this* conversation only, which is what makes it something a person
        // can hold in their head rather than a preference nobody remembers setting.
        const other = await chats.create(owner.id, {});
        expect(await app.server.approvals.granted(other.containerId, owner.id, "create_container")).toBe(false);
    });
});

/**
 * The route the window reads a conversation back with, which is not the same thing as the service
 * that assembles it.
 *
 * Everything else here calls `chats.transcript` directly, and that call was never the broken half.
 * A reply leaves Fastify by being **encoded** through the response schema, so `chatTranscriptSchema`
 * runs backwards on the way out — and a `.transform()` inside it cannot run backwards. For a day
 * every chat whose nodes carried a single step answered 500 here while the service answered
 * perfectly, which is why the test has to be an injected request and has to be about a turn that
 * actually ran a tool.
 */
describe("the transcript route", () => {
    it("serves a conversation whose answer has a rail of steps", async () => {
        const chat = await chats.create(owner.id, {});
        const { agentNodeId } = await turn(chat.containerId, "find the invoices");

        const response = await app.server.inject({
            method: "GET",
            url: `/api/chats/${chat.containerId}`,
            headers: auth(owner.token)
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        const answer = body.nodes.find((node: { id: string }) => node.id === agentNodeId);
        expect(answer.steps.length).toBeGreaterThan(0);
        expect(answer.steps.some((step: { kind: string }) => step.kind === "tool")).toBe(true);
    });
});

describe("the models route", () => {
    it("names the provider that is answering", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: "/api/agent/models",
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.provider).toBe("mock");
        expect(body.models.length).toBeGreaterThan(0);
    });
});

describe("the transcript is the container's own document (ADR 0110)", () => {
    /**
     * The storage swap, asserted from the outside.
     *
     * Everything below was true before `chat@1` and had to stay true after it, which is the point:
     * the wire types did not change, so a test that only read `ChatNode`s would have passed with the
     * transcript stored anywhere at all. What is actually being guarded is the handful of places the
     * rows were doing something a Loro map does not do for free — the claim on a message's document,
     * the active-child pointer surviving a round, and the platform being the only writer.
     */

    it("puts the whole transcript in the chat's content document, and nowhere else", async () => {
        const chat = await chats.create(owner.id, {});
        const question = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: question,
            parentId: null,
            content: "what about the roof",
            context: []
        });

        // Read the document directly rather than through the service: the assertion is about where
        // the bytes are, and going through `transcript()` would pass whatever the service used.
        const doc = await app.server.crdtService.document(chat.containerId, "content");
        const nodes = doc.getMap("nodes").toJSON() as Record<string, unknown>;
        expect(Object.keys(nodes)).toEqual([question]);
        expect(doc.getMap("meta").get("activeChildId")).toBe(question);

        const gone = await db.execute(
            sql`select count(*)::int as n from information_schema.tables
                where table_schema = 'public' and table_name in ('chat', 'chat_message')`
        );
        expect((gone as unknown as { n: number }[])[0]!.n).toBe(0);
    });

    it("accumulates a turn's rail across its rounds and settles the answer once", async () => {
        // ADR 0009 upserts the agent node at every round, and `chat@1` stores the rail as one key per
        // step so that doing so stays linear. What this guards is that the round-by-round writes
        // *compose* — each round's rail is the previous one plus its own — rather than replacing.
        //
        // (The narrower property, that rewriting a node keeps the active child a previous write set,
        // is guarded in `container-model`'s own suite: it needs a node that already has a child, and
        // an answer node never does while its turn is running.)
        const chat = await chats.create(owner.id, {});
        const question = uuidv7();
        const answer = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: question,
            parentId: null,
            content: "q",
            context: []
        });

        const steps: ChatStep[] = [];
        for (const round of [0, 1, 2]) {
            steps.push({ kind: "thinking", text: `round ${round}`, seconds: round });
            await chats.appendAgent(chat.containerId, {
                id: answer,
                parentId: question,
                content: "",
                steps: [...steps],
                status: "running",
                model: "mock",
                error: null
            });
        }
        await chats.appendAgent(chat.containerId, {
            id: answer,
            parentId: question,
            content: "the answer",
            steps: [...steps],
            status: "done",
            model: "mock",
            error: null
        });

        const path = await chats.activePath(chat.containerId);
        expect(path.map((node) => node.id)).toEqual([question, answer]);
        expect(path.at(-1)!.steps).toHaveLength(3);
        expect(path.at(-1)!.content).toBe("the answer");
    });

    it("writes one document per message however often it reconciles", async () => {
        // The row's `where container_id is null` claim is gone; the document's id is derived from the
        // chat and the node instead. Reconciling twice must therefore be a no-op rather than a second
        // page under the conversation.
        const chat = await chats.create(owner.id, {});
        const question = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: question,
            parentId: null,
            content: "# Gutters\nand what about those",
            context: []
        });
        const before = await containers.children(owner.id, chat.containerId, { limit: 50, includeDeleted: false });
        expect(before.items).toHaveLength(1);
        expect(before.items[0]!.title).toBe("Gutters");

        // Anything that settles a message reconciles again.
        await chats.setActive(owner.id, chat.containerId, null, question);
        const after = await containers.children(owner.id, chat.containerId, { limit: 50, includeDeleted: false });
        expect(after.items).toHaveLength(1);
        expect(after.items[0]!.id).toBe(before.items[0]!.id);
        expect((await chats.node(chat.containerId, question))!.containerId).toBe(before.items[0]!.id);
    });

    it("gives a fork its own documents rather than the original's", async () => {
        const chat = await chats.create(owner.id, {});
        const question = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: question,
            parentId: null,
            content: "shared",
            context: []
        });
        const origin = await containers.children(owner.id, chat.containerId, { limit: 50, includeDeleted: false });

        const forked = await chats.fork(owner.id, chat.containerId, question);
        expect(forked.forkOf?.containerId).toBe(chat.containerId);
        // The node id is reused deliberately (ADR 0009) — the *document* must not be, or filing the
        // fork's copy would reach back into the conversation it was taken from.
        const copies = await containers.children(owner.id, forked.containerId, { limit: 50, includeDeleted: false });
        expect(copies.items).toHaveLength(1);
        expect(copies.items[0]!.id).not.toBe(origin.items[0]!.id);
    });

    it("reads a chat's text out of the document for the index and the agent", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: uuidv7(),
            parentId: null,
            content: "the projection reads this",
            context: []
        });
        const projected = await app.server.textProjection.project(owner.id, chat.containerId);
        expect(projected.source).toBe("chat");
        expect(projected.text).toContain("the projection reads this");
    });

    it("refuses a user's update frame for a server-authored document", async () => {
        // The guarantee ADR 0009 got from there being no route. A transcript is an ordinary content
        // document now, so `edit` would otherwise be a licence to rewrite what somebody asked.
        const chat = await chats.create(owner.id, {});
        expect(await app.server.containerTypes.serverAuthored(chat.containerId)).toBe(true);

        const root = await containers.ensureUserRoot(owner.id);
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: `${prefix}-not-a-chat`,
            icon: null,
            config: null,
            linkTo: null
        });
        expect(await app.server.containerTypes.serverAuthored(folder.id)).toBe(false);
    });
});
