import type { AgentEvent } from "@note/protocol";
import type { LlmRequest, LlmToolCall, ProviderEvent } from "../src/agent/provider.js";
import { and, eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApprovalService } from "../src/agent/approvals.js";
import type { ChatService } from "../src/agent/chats.js";
import type { LlmProvider } from "../src/agent/provider.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AgentTurns } from "../src/agent/turns.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import type { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { agentApprovals, aclGrants, chatTurns, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { InlineJobs } from "../src/jobs/queue.js";

/**
 * A turn that survives the process it started in (ADR 0009).
 *
 * The interesting cases are all about **interruption**, and none of them can be tested by watching a
 * turn work: what has to be true is that a turn picked up by something that never started it carries
 * on correctly. So these tests do the honest version of a restart — they build a *second* set of
 * services over the same database and hand them the row — and they assert the two properties that
 * make that safe:
 *
 *  - a round that was interrupted between the model's answer and its tool results is **finished**,
 *    not started again, so nothing the turn already did happens twice;
 *  - an approval that was asked before the interruption is still on the list afterwards, and
 *    answering it starts the turn again.
 *
 * The provider here is scripted rather than the mock, because every one of these tests is about what
 * happens between two model calls and needs to say exactly what those calls were.
 */

const prefix = `turns-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let chats: ChatService;
let rootId: string;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
/** Somebody with an account and no grant on the owner's chats. */
const guest = { id: uuidv7(), email: `${prefix}-guest@example.test`, token: "" };

/**
 * One scripted round per entry: what the model says when it is asked for the nth time.
 *
 * A round can carry **both**, because that is what a real one usually does: the model says what it
 * has found and asks for the next tool in the same breath, and where that sentence ends up is the
 * whole of ADR 0074.
 */
type Script = { calls?: LlmToolCall[]; text?: string }[];

class ScriptedProvider implements LlmProvider {
    readonly name = "mock" as const;
    /** Every request it was given, so a test can assert what the *second* call was asked. */
    readonly seen: LlmRequest[] = [];
    private round = 0;

    constructor(private readonly script: Script) {}

    defaultModel(): string {
        return "scripted";
    }

    async models() {
        return [{ id: "scripted", label: "Scripted", isDefault: true }];
    }

    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        // A conversation is named after its first answer (`nameChat`), which is not a round of the
        // turn: answered with nothing, so the chat keeps its name, and neither counted nor scripted.
        if (request.responseFormat?.name === "chat_title") {
            return;
        }
        this.seen.push(request);
        const entry = this.script[this.round] ?? { text: "done" };
        this.round += 1;
        if (entry.text) {
            yield { type: "text", delta: entry.text };
        }
        if (entry.calls) {
            yield { type: "toolCalls", calls: entry.calls };
        }
    }
}

/** A whole set of services over the shared database — which is what "another process" means here. */
function instance(provider: LlmProvider): { turns: AgentTurns; approvals: ApprovalService; jobs: InlineJobs } {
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

/** Waits for a chat to have no turn in flight — a park makes `jobs.idle()` on its own a lie. */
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

async function transcript(chatId: string) {
    const path = await chats.activePath(chatId);
    return path.at(-1)!;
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
    // The app's own, rather than a second one built here: a chat's transcript is its container's
    // `chat@1` document now, so a service without the CRDT publisher would write turns that no open
    // window ever hears about — which is exactly the thing these tests are about.
    chats = app.server.chats;

    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    await db.insert(users).values({
        id: guest.id,
        email: guest.email,
        displayName: guest.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: guest.id, provider: "local", subject: guest.id });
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

describe("a turn is durable", () => {
    it("writes the answer into the transcript before it has finished it", async () => {
        const chat = await chats.create(owner.id, {});
        const { turns, jobs } = instance(new ScriptedProvider([{ text: "the answer" }]));

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "say something",
            context: []
        });
        // `send` returns when the work is durable, not when it is done: the node is already in the
        // tree, which is what a reload in the middle of a turn reads.
        const node = await transcript(chat.containerId);
        expect(node.role).toBe("agent");
        expect(["running", "done"]).toContain(node.status);

        await settled(jobs, chat.containerId);
        expect((await transcript(chat.containerId)).status).toBe("done");
        expect((await transcript(chat.containerId)).content).toBe("the answer");
    });

    it("writes no settlement at the end of a turn that changed something", async () => {
        // ADR 0074: the turn ends with the answer. The point of asserting it rather
        // than deleting the test is the last expectation — the settlement was a *second provider
        // call*, and "we stopped drawing it" and "we stopped making it" are different claims.
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const provider = new ScriptedProvider([
            {
                calls: [
                    {
                        id: "call_settle",
                        name: "create_container",
                        arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} settled` })
                    }
                ]
            },
            { text: "made it" }
        ]);
        const { turns, jobs } = instance(provider);

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make a folder",
            context: []
        });
        await settled(jobs, chat.containerId);

        const node = await transcript(chat.containerId);
        expect(node.content).toBe("made it");
        // No epilogue row of any kind. `settled` is not in the union any more (2026-09-05), so this
        // asks the question the union can still express: the turn ends at its answer.
        expect(node.steps.map((step) => step.kind)).not.toContain("settled");
        // The folder was still made: the turn is unchanged, only its epilogue is gone.
        const made = (await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false })).items.find(
            (child) => child.title === `${prefix} settled`
        );
        expect(made).toBeDefined();
        expect(provider.seen.filter((request) => request.responseFormat)).toHaveLength(0);
    });

    it("keeps what a round said as a row, not as part of the answer", async () => {
        /*
         * ADR 0074. The reported failure: "the answers the agent does in between are all rendered at
         * the end, which looks completely wrong." A round that ends in a tool call has not finished
         * answering, so what it said was narration — it belongs on the rail at the point it was said,
         * and the answer is what the *last* round wrote.
         */
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const provider = new ScriptedProvider([
            {
                text: "Found the Samples directory. Now let me make the folder.",
                calls: [
                    {
                        id: "call_said",
                        name: "create_container",
                        arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} said` })
                    }
                ]
            },
            { text: "Made it." }
        ]);
        const { turns, jobs } = instance(provider);

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make a folder in samples",
            context: []
        });
        await settled(jobs, chat.containerId);

        const node = await transcript(chat.containerId);
        expect(node.content, "the answer is the last round and nothing else").toBe("Made it.");
        const said = node.steps.filter((step) => step.kind === "said");
        expect(said).toEqual([{ kind: "said", text: "Found the Samples directory. Now let me make the folder." }]);
        // In the place it was said: before the call it was introducing, not collected at the end.
        expect(node.steps.map((step) => step.kind)).toEqual(["said", "tool"]);
    });

    it("makes exactly one provider call for a turn that only answered", async () => {
        // One round in, one answer out, and nothing after it (ADR 0074).
        const chat = await chats.create(owner.id, {});
        const provider = new ScriptedProvider([{ text: "forty-two" }]);
        const { turns, jobs } = instance(provider);

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "what is six times seven",
            context: []
        });
        await settled(jobs, chat.containerId);

        expect((await transcript(chat.containerId)).content).toBe("forty-two");
        expect(provider.seen).toHaveLength(1);
    });

    it("finishes an interrupted round instead of starting it again", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const call: LlmToolCall = {
            id: "call_1",
            name: "create_container",
            arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} once` })
        };

        // The row as a process that died mid-round leaves it: the model's answer is written down and
        // the tool it asked for has no result yet.
        const turnId = uuidv7();
        const userNodeId = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: userNodeId,
            parentId: null,
            content: "make it",
            context: []
        });
        await db.insert(chatTurns).values({
            id: turnId,
            chatId: chat.containerId,
            userId: owner.id,
            userNodeId,
            parentId: null,
            model: "scripted",
            state: "running",
            round: 0,
            messages: [
                { role: "system", content: "you are a test" },
                { role: "user", content: "make it" },
                { role: "assistant", content: "", toolCalls: [call] }
            ],
            steps: []
        });

        // The provider is only asked to *finish*; if the resumed turn asked for the tool again, the
        // script's first entry would be spent on a second call and the assertion below would fail.
        const provider = new ScriptedProvider([{ text: "made it" }]);
        const { turns, jobs } = instance(provider);
        await turns.advance(turnId);
        await settled(jobs, chat.containerId);

        const children = await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false });
        expect(children.items.filter((child) => child.title === `${prefix} once`)).toHaveLength(1);
        // One *conversation* call, and it was given the tool's result — the round was finished, not
        // repeated. Every provider call in a chat turn is a round again since ADR 0074; the filter on
        // `responseFormat` was there to exclude the settlement, which no longer exists.
        const rounds = provider.seen;
        expect(rounds).toHaveLength(1);
        expect(rounds[0]!.messages.some((message) => message.role === "tool")).toBe(true);
    });

    it("does not run a tool whose result is already in the conversation", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "auto" });
        const call: LlmToolCall = {
            id: "call_1",
            name: "create_container",
            arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} never` })
        };
        const turnId = uuidv7();
        const userNodeId = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: userNodeId,
            parentId: null,
            content: "make it",
            context: []
        });
        await db.insert(chatTurns).values({
            id: turnId,
            chatId: chat.containerId,
            userId: owner.id,
            userNodeId,
            parentId: null,
            model: "scripted",
            state: "running",
            messages: [
                { role: "user", content: "make it" },
                { role: "assistant", content: "", toolCalls: [call] },
                { role: "tool", toolCallId: "call_1", content: "created it" }
            ],
            steps: []
        });

        const { turns, jobs } = instance(new ScriptedProvider([{ text: "already done" }]));
        await turns.advance(turnId);
        await settled(jobs, chat.containerId);

        const children = await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false });
        expect(children.items.filter((child) => child.title === `${prefix} never`)).toHaveLength(0);
    });

    it("stops a turn that keeps being interrupted rather than feeding a worker to it", async () => {
        const chat = await chats.create(owner.id, {});
        const turnId = uuidv7();
        const userNodeId = uuidv7();
        await chats.appendUser(chat.containerId, {
            authorId: owner.id,
            id: userNodeId,
            parentId: null,
            content: "hello",
            context: []
        });
        await db.insert(chatTurns).values({
            id: turnId,
            chatId: chat.containerId,
            userId: owner.id,
            userNodeId,
            parentId: null,
            model: "scripted",
            state: "running",
            attempts: 3,
            answer: "half an answer",
            messages: [{ role: "user", content: "hello" }],
            steps: []
        });

        const { turns } = instance(new ScriptedProvider([{ text: "should never be asked" }]));
        await turns.advance(turnId);

        const node = await transcript(chat.containerId);
        expect(node.status).toBe("error");
        expect(node.error).toContain("interrupted");
        // What it had is kept. A turn that is given up on is not a turn that is deleted.
        expect(node.content).toBe("half an answer");
        expect(await db.select().from(chatTurns).where(eq(chatTurns.id, turnId))).toHaveLength(0);
    });
});

describe("a question outlives the process that asked it", () => {
    it("is still on the list afterwards, and answering it carries the turn on", async () => {
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        const title = `${prefix} approved`;
        const first = instance(
            new ScriptedProvider([
                {
                    calls: [
                        {
                            id: "call_1",
                            name: "create_container",
                            arguments: JSON.stringify({ parentId: rootId, type: "directory", title })
                        }
                    ]
                },
                { text: "done" }
            ])
        );

        await first.turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make it",
            context: []
        });
        await first.jobs.idle();

        // Parked: the row says so, the node says so, and the worker is free.
        const [parked] = await db.select().from(chatTurns).where(eq(chatTurns.chatId, chat.containerId));
        expect(parked!.state).toBe("awaiting");
        expect(parked!.awaitingApprovalId).not.toBeNull();
        expect((await transcript(chat.containerId)).status).toBe("awaiting");

        // Another process entirely — one that never asked the question and has no memory of the turn.
        const second = instance(new ScriptedProvider([{ text: "done" }]));
        const events: AgentEvent[] = [];
        second.turns.onEvent = (_userId, _chatId, _nodeId, event) => events.push(event);
        const outstanding = await second.approvals.outstanding(owner.id);
        const question = outstanding.find((entry) => entry.id === parked!.awaitingApprovalId);
        expect(question, "the question survived the process that asked it").toBeTruthy();
        expect(question!.tool).toBe("create_container");

        await second.approvals.answer(owner.id, question!.id, "approve");
        await settled(second.jobs, chat.containerId);

        const children = await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false });
        expect(children.items.filter((child) => child.title === title)).toHaveLength(1);
        expect((await transcript(chat.containerId)).status).toBe("done");

        /*
         * And the windows are told the turn started again.
         *
         * Without this the answer is the last thing anybody sees: a client that watched the turn park
         * has thrown its live turn away, so every `tool` and `delta` of the rounds after the answer
         * arrives with nothing to apply it to and is dropped. The transcript sits on "Waiting for
         * you" until the turn settles — which is the whole of the bug this event exists for, and it
         * has to come **before** the work rather than with it.
         */
        const resumed = events.findIndex((event) => event.kind === "resumed");
        expect(resumed, "the resume is announced").toBeGreaterThanOrEqual(0);
        expect(events.slice(0, resumed).some((event) => event.kind === "tool")).toBe(false);
        const announced = events[resumed];
        expect(announced!.kind === "resumed" && announced.node.status).toBe("running");
    });

    it("waits for its answer however long that takes, and across a restart", async () => {
        // The reported wish (ADR 0235): "requests from agents in chats to approve should never time
        // out (even when I only want to answer it a day later)". It used to be refused after ten
        // minutes by the heartbeat's sweep, and the turn behind it settled as done.
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        const title = `${prefix} a day later`;
        const script: Script = [
            {
                calls: [
                    {
                        id: "call_1",
                        name: "create_container",
                        arguments: JSON.stringify({ parentId: rootId, type: "directory", title })
                    }
                ]
            },
            { text: "Made it" }
        ];
        const first = instance(new ScriptedProvider(script));

        await first.turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make it",
            context: []
        });
        await first.jobs.idle();

        const [parked] = await db.select().from(chatTurns).where(eq(chatTurns.chatId, chat.containerId));
        const asked = (await first.approvals.outstanding(owner.id)).find(
            (request) => request.id === parked!.awaitingApprovalId
        );
        expect(asked?.expiresAt, "a chat's question has no expiry").toBeNull();

        // A day on, without waiting a day: the question and the parked turn both look old.
        const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        await db.update(agentApprovals).set({ createdAt: dayAgo }).where(eq(agentApprovals.id, asked!.id));
        await db.update(chatTurns).set({ updatedAt: dayAgo }).where(eq(chatTurns.id, parked!.id));
        const ticked = await first.turns.tick();
        expect(ticked.settled, "the heartbeat does not give up on a parked turn").toBe(0);
        const [still] = await db.select().from(chatTurns).where(eq(chatTurns.id, parked!.id));
        expect(still?.state).toBe("awaiting");
        expect((await first.approvals.outstanding(owner.id)).map((request) => request.id)).toContain(asked!.id);

        // Answered on another instance that never saw the question: a deploy in between.
        const second = instance(new ScriptedProvider(script.slice(1)));
        await second.approvals.answer(owner.id, asked!.id, "approve");
        await settled(second.jobs, chat.containerId);

        const children = await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false });
        expect(children.items.filter((child) => child.title === title)).toHaveLength(1);
        expect((await transcript(chat.containerId)).status).toBe("done");
    });

    it("still lapses for a workflow's question, which nobody is watching", async () => {
        const { approvals } = instance(new ScriptedProvider([]));
        const asked = await approvals.request({
            userId: owner.id,
            chatId: null,
            tool: "workflow.ask",
            risk: "confirm",
            question: `${prefix} anybody there?`,
            args: {}
        });
        expect(asked.expiresAt).not.toBeNull();
        await db
            .update(agentApprovals)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(agentApprovals.id, asked.id));
        expect(await approvals.sweep()).toBeGreaterThan(0);
        expect((await approvals.outstanding(owner.id)).map((request) => request.id)).not.toContain(asked.id);
    });
});

describe("stopping a turn that is waiting on a question", () => {
    it("settles it and takes the question away", async () => {
        /*
         * The reported failure: "the stop button does absolutely nothing when e.g. an approve request
         * is there." Half of it was the browser, which sent nothing at all — a parked turn has no live
         * stream and Stop was guarded on having one. This is the other half: what the server does when
         * the frame arrives, for a turn that has no worker to interrupt.
         */
        const chat = await chats.create(owner.id, {});
        await chats.update(owner.id, chat.containerId, { mode: "ask" });
        const title = `${prefix} stopped`;
        const { turns, approvals, jobs } = instance(
            new ScriptedProvider([
                {
                    text: "Making the folder now.",
                    calls: [
                        {
                            id: "call_1",
                            name: "create_container",
                            arguments: JSON.stringify({ parentId: rootId, type: "directory", title })
                        }
                    ]
                },
                { text: "never reached" }
            ])
        );

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make it",
            context: []
        });
        await jobs.idle();
        expect(await approvals.outstanding(owner.id), "parked on the question").not.toHaveLength(0);

        await turns.abort(owner.id, chat.containerId);
        await jobs.idle();

        const node = await transcript(chat.containerId);
        expect(node.status, "stopped, rather than still waiting").toBe("aborted");
        expect(
            node.steps.some((step) => step.kind === "said"),
            "and it keeps what it had"
        ).toBe(true);
        expect(
            (await approvals.outstanding(owner.id)).filter((request) => request.chatId === chat.containerId),
            "a question nothing is waiting for is not a question"
        ).toHaveLength(0);
        // Nothing was made: stopping is not answering.
        const children = await containers.children(owner.id, rootId, { limit: 200, includeDeleted: false });
        expect(children.items.filter((child) => child.title === title)).toHaveLength(0);
    });
});

/** A scripted provider that lets a test do something while a round is being asked for. */
class HookedProvider extends ScriptedProvider {
    constructor(
        script: Script,
        private readonly before: (round: number) => Promise<void>
    ) {
        super(script);
    }

    override async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        await this.before(this.seen.length);
        yield* super.stream(request);
    }
}

describe("steering a turn while it runs", () => {
    it("reads a message written mid-turn at the next round, where it arrived", async () => {
        // The reported wish: "I want to be able to send messages even while the agent is working,
        // these should act as steering." The round that was about to be the answer becomes
        // narration, and the model is asked again with the message in front of it.
        const chat = await chats.create(owner.id, {});
        // Filled in once the services exist; the provider is built first because they are built from it.
        const services: { turns?: AgentTurns } = {};
        const steerId = uuidv7();
        const provider = new HookedProvider(
            [{ text: "Here is a draft." }, { text: "Here it is, shorter." }],
            async (round) => {
                if (round === 0) {
                    await services.turns!.steer({
                        userId: owner.id,
                        chatId: chat.containerId,
                        userNodeId: steerId,
                        agentNodeId: uuidv7(),
                        parentId: null,
                        text: "make it shorter",
                        context: []
                    });
                }
            }
        );
        const built = instance(provider);
        const turns = built.turns;
        services.turns = turns;
        const events: AgentEvent[] = [];
        turns.onEvent = (_user, _chat, _node, event) => events.push(event);

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "write a summary",
            context: []
        });
        await settled(built.jobs, chat.containerId);

        const node = await transcript(chat.containerId);
        expect(node.content).toBe("Here it is, shorter.");
        expect(node.steps).toEqual([
            { kind: "said", text: "Here is a draft." },
            { kind: "steer", id: steerId, text: "make it shorter" }
        ]);
        expect(provider.seen, "one more round, not a second turn").toHaveLength(2);
        expect(provider.seen[1]!.messages.at(-1)).toEqual({ role: "user", content: "make it shorter" });
        expect(events.some((event) => event.kind === "tool" && event.step.kind === "steer")).toBe(true);
        // A later turn is told what the answer was shaped by.
        expect((await chats.activePath(chat.containerId)).map((entry) => entry.role)).toEqual(["user", "agent"]);
    });

    it("asks what was written as the next turn when the turn stops before reading it", async () => {
        const chat = await chats.create(owner.id, {});
        const provider = new ScriptedProvider([
            {
                calls: [
                    {
                        id: "call_steer_park",
                        name: "create_container",
                        arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} steer` })
                    }
                ]
            },
            { text: "Named it Trip instead." }
        ]);
        const { turns, jobs } = instance(provider);
        const agentNodeId = uuidv7();

        await turns.send({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: uuidv7(),
            agentNodeId,
            parentId: null,
            text: "make a folder",
            context: []
        });
        await jobs.idle();
        expect((await transcript(chat.containerId)).status, "parked on the question").toBe("awaiting");

        const steerId = uuidv7();
        await turns.steer({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: steerId,
            agentNodeId: uuidv7(),
            parentId: agentNodeId,
            text: "no, call it Trip",
            context: []
        });
        await turns.abort(owner.id, chat.containerId);
        await settled(jobs, chat.containerId);

        const path = await chats.activePath(chat.containerId);
        expect(path.map((entry) => [entry.role, entry.status])).toEqual([
            ["user", "done"],
            ["agent", "aborted"],
            ["user", "done"],
            ["agent", "done"]
        ]);
        expect(path[2]!.id, "under the id the window drew it with").toBe(steerId);
        expect(path[2]!.content).toBe("no, call it Trip");
        expect(path[3]!.content).toBe("Named it Trip instead.");
    });

    it("starts a turn with it when no turn is running", async () => {
        const chat = await chats.create(owner.id, {});
        const { turns, jobs } = instance(new ScriptedProvider([{ text: "Hello." }]));
        const steerId = uuidv7();

        await turns.steer({
            userId: owner.id,
            chatId: chat.containerId,
            userNodeId: steerId,
            agentNodeId: uuidv7(),
            parentId: null,
            text: "hi",
            context: []
        });
        await settled(jobs, chat.containerId);

        const path = await chats.activePath(chat.containerId);
        expect(path.map((entry) => entry.id)[0]).toBe(steerId);
        expect(path.at(-1)!.content).toBe("Hello.");
    });
});

/**
 * The two guards on the frame a person writes while a turn runs (security review 2026-09-17, L2, L3).
 *
 * The rows are written by hand rather than by running a turn: what is under test is the door the
 * socket knocks on, and a scripted provider would only decide when the queue happens to be emptied.
 */
describe("what may be written into a running turn", () => {
    /** A turn parked on this chat, for this user, with nothing carrying it. */
    async function turnRow(chatId: string, userId: string): Promise<string> {
        const id = uuidv7();
        await db.insert(chatTurns).values({
            id,
            chatId,
            userId,
            state: "awaiting",
            userNodeId: uuidv7(),
            parentId: null,
            model: "mock"
        });
        return id;
    }

    async function steeringOf(turnId: string) {
        const [row] = await db.select({ steering: chatTurns.steering }).from(chatTurns).where(eq(chatTurns.id, turnId));
        return row!.steering;
    }

    it("refuses a message from somebody who may no longer edit the chat", async () => {
        // The grantee whose share was taken back while their turn was still running. Queuing matched
        // the chat id and the user id and asked the ACL nothing, so they went on writing into a
        // transcript they could not open.
        const chat = await chats.create(owner.id, {});
        const turnId = await turnRow(chat.containerId, guest.id);
        const { turns } = instance(new ScriptedProvider([{ text: "Hello." }]));

        await expect(
            turns.steer({
                userId: guest.id,
                chatId: chat.containerId,
                userNodeId: uuidv7(),
                agentNodeId: uuidv7(),
                parentId: null,
                text: "keep going",
                context: []
            })
        ).rejects.toThrow();
        expect(await steeringOf(turnId)).toEqual([]);
        await db.delete(chatTurns).where(eq(chatTurns.id, turnId));
    });

    it("takes what a person can type and refuses the queue past its bound", async () => {
        const chat = await chats.create(owner.id, {});
        const turnId = await turnRow(chat.containerId, owner.id);
        const { turns } = instance(new ScriptedProvider([{ text: "Hello." }]));
        const write = (text: string) =>
            turns.steer({
                userId: owner.id,
                chatId: chat.containerId,
                userNodeId: uuidv7(),
                agentNodeId: uuidv7(),
                parentId: null,
                text,
                context: []
            });

        for (let index = 0; index < 16; index++) {
            await write(`message ${index}`);
        }
        expect(await steeringOf(turnId)).toHaveLength(16);
        // Refused, and said so: a message that went nowhere silently is the failure this path exists
        // to avoid, and it must not start a second turn either.
        await expect(write("one too many")).rejects.toThrow(/as much waiting for it/);
        expect(await steeringOf(turnId)).toHaveLength(16);

        // The same bound in bytes, which is what actually protects the next round: one frame may
        // carry a hundred thousand characters.
        await db
            .update(chatTurns)
            .set({ steering: [{ id: uuidv7(), text: "x".repeat(1024 * 1024) }] })
            .where(eq(chatTurns.id, turnId));
        await expect(write("and one more")).rejects.toThrow(/as much waiting for it/);
        expect(await steeringOf(turnId)).toHaveLength(1);
        await db.delete(chatTurns).where(eq(chatTurns.id, turnId));
    });
});

describe("one turn per chat, not per user", () => {
    it("refuses a second turn in the same conversation and allows one in another", async () => {
        const one = await chats.create(owner.id, {});
        const two = await chats.create(owner.id, {});
        await chats.update(owner.id, one.containerId, { mode: "ask" });

        // A turn that parks is a turn that is still running, which is what makes this testable
        // without a slow model: the row stays until somebody answers.
        const { turns, jobs } = instance(
            new ScriptedProvider([
                {
                    calls: [
                        {
                            id: "call_1",
                            name: "create_container",
                            arguments: JSON.stringify({ parentId: rootId, type: "directory", title: `${prefix} busy` })
                        }
                    ]
                },
                { text: "done" }
            ])
        );
        await turns.send({
            userId: owner.id,
            chatId: one.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "make it",
            context: []
        });
        await jobs.idle();

        await expect(
            turns.send({
                userId: owner.id,
                chatId: one.containerId,
                userNodeId: uuidv7(),
                agentNodeId: uuidv7(),
                parentId: null,
                text: "and again",
                context: []
            })
        ).rejects.toThrow(/already running/i);

        // The other conversation is not the same conversation.
        const other = instance(new ScriptedProvider([{ text: "sure" }]));
        await other.turns.send({
            userId: owner.id,
            chatId: two.containerId,
            userNodeId: uuidv7(),
            agentNodeId: uuidv7(),
            parentId: null,
            text: "something else",
            context: []
        });
        await settled(other.jobs, two.containerId);
        expect((await transcript(two.containerId)).content).toBe("sure");

        // Clean up the parked one so the suite's own teardown is not the thing that ends it.
        await turns.abort(owner.id, one.containerId);
        expect(
            await db
                .select()
                .from(chatTurns)
                .where(and(eq(chatTurns.chatId, one.containerId)))
        ).toHaveLength(0);
    });
});
