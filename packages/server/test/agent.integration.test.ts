import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatService } from "../src/agent/chats.js";
import { MockProvider } from "../src/agent/mock.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { buildTools, type ToolDeps } from "../src/agent/tools.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import { AuthService } from "../src/auth/service.js";
import { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, containers as containerRows, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { AgentEvent } from "@note/protocol";

/**
 * The agent against a real Postgres (Note.md §8.1, ADR 0009).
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
/** What `buildTools` needs, assembled once — the tool tests call the tools directly. */
let toolDeps: () => ToolDeps;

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

/** Runs a whole turn and returns the events it emitted, in order. */
async function turn(
    chatId: string,
    text: string,
    options: { parentId?: string | null; userId?: string } = {}
): Promise<{ events: AgentEvent[]; userNodeId: string; agentNodeId: string }> {
    const userNodeId = uuidv7();
    const agentNodeId = uuidv7();
    const events: AgentEvent[] = [];
    await runtime.run(
        {
            userId: options.userId ?? owner.id,
            chatId,
            userNodeId,
            agentNodeId,
            parentId: options.parentId ?? null,
            text,
            context: []
        },
        { signal: new AbortController().signal, finalizing: () => false },
        (event) => events.push(event)
    );
    return { events, userNodeId, agentNodeId };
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
    containers = new ContainerService(db, acl, types, app.server.log);
    authService = new AuthService(db, config, app.server.log);
    chats = new ChatService(db, acl, containers, authService, app.server.log);
    toolDeps = () => ({
        db,
        acl,
        containers,
        types,
        projection: app.server.documentProjection,
        crdt: new CrdtService(db, app.server.log),
        search: app.server.searchService,
        content: app.server.contentWriter,
        text: app.server.textProjection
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
        // The hub only fans out; nothing in these tests is watching a socket.
        sync: { publishServerUpdate: () => {} } as never,
        chats,
        provider: new MockProvider(),
        log: app.server.log
    });

    for (const user of [owner, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    stranger.token = await login(stranger);
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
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
        const tools = await buildTools(toolDeps());
        const list = tools.find((tool) => tool.spec.name === "list_children")!;
        const root = await containers.ensureUserRoot(owner.id);

        for (const args of [{}, { containerId: "" }]) {
            const outcome = await list.run({ userId: owner.id }, args);
            expect(outcome.detail).toContain(root.id);
            expect(outcome.detail).toContain("the user's own root");
        }
        // An id that is merely wrong is still an error: silently listing the roots for "root" would
        // teach the model that invented ids work.
        await expect(list.run({ userId: owner.id }, { containerId: "root" })).rejects.toThrow(/uuid/i);
        expect(list.spec.parameters.required).toEqual([]);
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

        const tools = await buildTools(toolDeps());
        const list = tools.find((tool) => tool.spec.name === "list_children")!;
        const read = tools.find((tool) => tool.spec.name === "read_container")!;

        const shallow = await list.run({ userId: owner.id }, { containerId: root.id });
        expect(shallow.detail).toContain(folder.id);
        expect(shallow.detail).not.toContain(child.id);

        const deep = await list.run({ userId: owner.id }, { containerId: root.id, depth: 2 });
        expect(deep.detail).toContain(child.id);

        // A directory has no text and never will; its content is its children, and reading one used
        // to answer "no text projection" — true, useless, and the end of the walk.
        const inside = await read.run({ userId: owner.id }, { containerId: folder.id });
        expect(inside.detail).toContain(child.id);
        expect(inside.detail).not.toContain("no text projection");
    });

    /**
     * The regression this suite did not have (2026-08-19). `readText` tested `type === "document"`
     * and fell through to the search index for everything else — where `SearchService` had made the
     * same mistake, so the fallback held a title. Six types declare `document@1`; five of them were
     * unreadable, which is why "summarise this thread" answered from subject lines, §7.8's "mirrored
     * locally for agent access" produced a list of page names, and the agent could not read back a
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
            sortKey: "a900",
            title: "Re: the quarterly numbers",
            ownerId: owner.id
        });
        await app.server.contentWriter.apply(messageId, "Hello,\n\nthe figures are attached. — Ada", "replace");

        const tools = await buildTools(toolDeps());
        const read = tools.find((tool) => tool.spec.name === "read_container")!;
        const outcome = await read.run({ userId: owner.id }, { containerId: messageId });

        expect(outcome.detail).toContain("the figures are attached");
        expect(outcome.detail).not.toContain("no text projection");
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
