import {
    BulkJobs,
    bundleBeside,
    changedContainer,
    consoleLogger,
    definePluginService,
    mirrorAction,
    readMirrorInput,
    readSearchInput,
    searchAction,
    serveRpc,
    snippetAround,
    toTextAction,
    waitForToken
} from "@note/plugin-sdk-server";
import { configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { ChatMirror } from "./mirror.js";
import type { ImportProgress } from "./mirror/import.js";
import { titleOf } from "./mirror/messages.js";
import { roomsToSearch, scopeOf, type RoomScope } from "./mirror/rooms.js";
import { watchHeap } from "./heap-watch.js";
import { ChatRealtime } from "./realtime.js";
import { RocketChatSource } from "./rocketchat.js";
import { readSettings, type ChatMessage, type ChatRoom } from "./source.js";
import { formHandlers } from "./forms.js";
import type { ServiceContext } from "./service-context.js";
import { acceptDraft, draftCourier, sendNow, type SendPayload } from "./sending.js";
import * as upstreamRooms from "./upstream-rooms.js";
import * as messageActions from "./message-actions.js";

/**
 * The RocketChat plugin's backend service.
 *
 * The second one, and it is short because the first one paid for the road: accounts, secrets, content
 * writes and the RPC proxy all came with ADR 0010, so what is left here is RocketChat's own API and
 * the loop around it.
 */

const logger = consoleLogger("chat");

// The one record a heap that fills leaves of what filled it (`heap-watch.ts`).
watchHeap(logger);

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
const port = Number(process.env.ROCKETCHAT_SERVICE_PORT ?? 4312);
/** The plugin's own frontend, served beside `/rpc` so the platform can install it from here. */
const bundle = bundleBeside(import.meta.url);
/**
 * How often the tick runs: reconnect what needs reconnecting, and poll whatever realtime is not
 * carrying (ADR 0069).
 *
 * It is no longer how quickly a message arrives — a connected server's messages arrive in the time a
 * round trip takes — which is why this can stay at half a minute without anybody noticing it.
 */
const pollMs = Number(process.env.ROCKETCHAT_POLL_MS ?? 30_000);
/**
 * How often a **connected** server is nonetheless read in full.
 *
 * The socket carries messages, unread counts and new rooms, and there are still facts only a listing
 * has: a room renamed while the socket was down and never spoken in since, a topic edited, a picture
 * changed, somebody's status. Fifteen minutes is the compromise — two listings an hour on an account
 * that would otherwise cost a hundred and twenty.
 */
const fullPassMs = Number(process.env.ROCKETCHAT_FULL_PASS_MS ?? 900_000);
/** `ROCKETCHAT_REALTIME=off` falls back to polling alone: the behaviour before ADR 0069. */
const realtimeEnabled = (process.env.ROCKETCHAT_REALTIME ?? "on").toLowerCase() !== "off";
/**
 * The gap a whole-room fetch leaves between pages of history.
 *
 * A page is fifty messages, so a second and a half between them is about two thousand messages a
 * minute — slower than a person scrolling hard, which is the pace this is meant to keep. It is the
 * reason "fetch the whole history" can be offered at all: the room arrives over minutes, and
 * RocketChat never sees a burst it would be right to throttle.
 */
const bulkPaceMs = Number(process.env.ROCKETCHAT_BULK_PACE_MS ?? 1500);

/**
 * `ROCKETCHAT_SERVICE_TOKEN` first, then `NOTE_SERVICE_TOKEN`, then `NOTE_SERVICE_TOKEN_FILE`. Until there
 * is one, the bundle is served and nothing else (ADR 0233).
 */
const token = await waitForToken({ env: "ROCKETCHAT", pluginId: "dev.note.rocketchat", port, bundle, logger });

let mirror: ChatMirror | undefined;
let realtime: ChatRealtime | undefined;
/** Whole-room fetches in flight, one per room, paced and cancellable. */
const jobs = new BulkJobs({ paceMs: bulkPaceMs });
/** How far each of those has got, by room. See `importStatus`. */
const importing = new Map<string, ImportProgress>();

/** Runs one room's import as its job, keeping {@link importing} up to date for as long as it runs. */
function startImport(room: Container, serverId: string, depth: "window" | "full", running: ChatMirror) {
    importing.set(room.id, { phase: "reading", read: 0, written: 0, total: 0 });
    return jobs
        .start(room.id, (job) =>
            running.importRoom(serverId, room.id, {
                depth,
                job,
                progress: (state) => importing.set(room.id, state)
            })
        )
        .finally(() => importing.delete(room.id));
}
/** When each server was last read in full, so a connected one still gets one now and then. */
const lastFullPass = new Map<string, number>();

const service = definePluginService({
    baseUrl,
    token,
    pluginId: "dev.note.rocketchat",
    logger,
    onReady: async (identity, client) => {
        logger.info(`connected to the platform as ${identity.pluginId}`);
        const running = (mirror ??= new ChatMirror({ client, logger, firstPages: true }));
        // Before the sockets, not after: each connection reconciles its own server as it comes up
        // (ADR 0069), and a pass here as well would be the same listing twice on every start.
        if (realtimeEnabled) {
            await ensureRealtime(client).reconcile();
        } else {
            await running.syncAll();
        }
    },
    onContainerChanged: async (event, client) => {
        const container = await changedContainer(event, client, "rocketchat-server");
        if (container) {
            mirror ??= new ChatMirror({ client, logger, firstPages: true });
            await mirror.syncServer(container.id);
            lastFullPass.set(container.id, Date.now());
            // An address or a credential that has just changed is a socket that has to be rebuilt.
            if (realtimeEnabled) {
                await ensureRealtime(client).reconcile();
            }
        }
    }
});

const identity = await service.start();
logger.info(`mirroring ${identity.containerTypes.join(", ")}`);

/**
 * The realtime supervisor, built the first time anything needs it (ADR 0069).
 *
 * An event names a room; what happens then is a targeted read through the same mirror and the same
 * per-server queue as a polled one, so a message that arrives over the socket and a message found by
 * a pass are stored by identical code.
 */
function ensureRealtime(client: typeof service.client): ChatRealtime {
    return (realtime ??= new ChatRealtime({
        client,
        logger,
        onRoom: async (serverId, roomId, hints, read) => {
            const running = (mirror ??= new ChatMirror({ client, logger, firstPages: true }));
            await running.syncOneRoom(serverId, roomId, hints, { read });
        },
        onMessages: async (serverId, roomId, messages) => {
            const running = (mirror ??= new ChatMirror({ client, logger, firstPages: true }));
            await running.applyMessages(serverId, roomId, messages);
        },
        onPresence: async (serverId, username, status) => {
            const running = (mirror ??= new ChatMirror({ client, logger, firstPages: true }));
            await running.applyPresence(serverId, username, status);
        },
        onResumed: async (serverId) => {
            // Everything that happened while the socket was down is gone — DDP has no replay — so a
            // connection begins with the pass it replaces.
            const running = (mirror ??= new ChatMirror({ client, logger, firstPages: true }));
            await running.syncServer(serverId);
            lastFullPass.set(serverId, Date.now());
        }
    }));
}

/**
 * The account a container belongs to, found by walking up.
 *
 * Not a fixed number of steps, because there is no fixed number any more: a channel is two levels
 * under its server now that the sections are containers, a message is three, and a file attached to a
 * message is four. Walking until the type says `rocketchat-server` is the only version of this that
 * is right for all of them.
 */
async function serverOf(containerId: string): Promise<Container> {
    let current: Container | undefined = await service.client.getContainer(containerId);
    for (let step = 0; step < 6 && current; step += 1) {
        if (current.type === "rocketchat-server") {
            return current;
        }
        current = current.parentId ? await service.client.getContainer(current.parentId) : undefined;
    }
    throw new Error("That container is not inside a RocketChat server");
}

/**
 * Which rooms a mirror called on `containerId` may file into ({@link scopeOf}): a message or a draft
 * stands for the room it is in, since a reveal from inside a room is the same click as from the room.
 */
async function mirrorScope(containerId: string): Promise<RoomScope> {
    const container = await service.client.getContainer(containerId);
    if ((container.type === "rocketchat-message" || container.type === "rocketchat-draft") && container.parentId) {
        return scopeOf(await service.client.getContainer(container.parentId));
    }
    return scopeOf(container);
}

/** A signed-in source for one server container, from its own config and its own secrets. */
async function connect(server: Container): Promise<RocketChatSource> {
    const secrets = await service.client.getSecrets(server.id);
    return new RocketChatSource(readSettings((server.config as Record<string, unknown>) ?? {}, secrets));
}

/**
 * The channel container `containerId` names, with its upstream room id. Throws
 * "`<action>` must be called on a channel" for any other container, and "That channel has no
 * upstream id" for a channel without one.
 */
async function upstreamChannel(
    containerId: string,
    action: string
): Promise<{ channel: Container; channelId: string }> {
    const channel = await service.client.getContainer(containerId);
    if (channel.type !== "rocketchat-channel") {
        throw new Error(`${action} must be called on a channel`);
    }
    const channelId = configText(channel, "channelId");
    if (!channelId) {
        throw new Error("That channel has no upstream id");
    }
    return { channel, channelId };
}

/**
 * How long an action that has already reached RocketChat waits to see itself mirrored.
 *
 * The read-back is a courtesy — it is what puts a sent message where it was typed rather than at the
 * next socket event — and the action has succeeded whether or not it finishes. It queues behind
 * whatever else is reading this server, which can be a page of history waiting on the rate limiter,
 * so it is given a few seconds and then left to finish on its own.
 */
const echoWaitMs = 5_000;

/**
 * Reads back the **one room** an action just wrote to.
 *
 * It was a pass over the whole account — a `chat.syncMessages` per opened room — so sending one message
 * in an account with a dozen rooms open was a dozen requests against a limit of ten a minute, and the
 * 429 that came back failed a send that had already gone out. A failure here is logged and nothing
 * more, for the same reason.
 */
async function echo(serverId: string, room: Container): Promise<void> {
    const channelId = configText(room, "channelId");
    if (!channelId) {
        return;
    }
    mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
    const reading = mirror.syncOneRoom(serverId, channelId).catch((error: unknown) => {
        logger.warn(`could not read back what was just written to ${room.title}`, error);
    });
    await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, echoWaitMs).unref())]);
}

/** The mirror every handler shares, built the first time anything needs it. */
function runningMirror(): ChatMirror {
    return (mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true }));
}

/** What the handler modules share with this file (`service-context.ts`). */
const context: ServiceContext = {
    client: service.client,
    logger,
    mirror: runningMirror,
    serverOf,
    connect,
    echo,
    upstreamChannel
};

/** Every accepted draft's send, from here on this service's (`sending.ts`, ADR 0025). */
const courier = draftCourier(context, token);

/** How many of a room's messages its projection carries. The last N, not the first N — see below. */
const maxRoomMessages = 80;

/** How many hits one upstream search takes from each room it asks. */
const perRoomHits = 10;
/**
 * How many of those rooms are asked at once.
 *
 * Serially, twelve rooms is twelve round trips end to end and a search box that lags a second behind
 * the typing. All twelve at once is a burst somebody else's server would be right to throttle. Four
 * is the middle: three waves, and the whole search costs about what one request does.
 */
const searchConcurrency = 4;

/** Slash commands and the forms apps open for them (ADR 0231). */
const forms = formHandlers({ client: service.client, logger, key: token, serverOf, connect, echo });

const rpc = serveRpc({
    bundle,
    token,
    port,
    logger,
    handlers: {
        /**
         * A room's text (ADR 0036): the messages that have been mirrored, oldest first.
         *
         * **The most recent ones**, not the first ones, when there are more than fit. A room is read
         * to find out what is being said in it now, and a projection that answered with the first
         * fifty messages of a channel opened two years ago would be reliably useless in a way that is
         * hard to notice — it *has* content, and the content is wrong.
         *
         * What is mirrored is what this reads. It does not fetch: pulling more history is
         * `rocketchat-channel.refresh` and `fetchAll`, which are operations somebody asks for and
         * which the agent is bounded on (ADR 0035). A projection that quietly fetched would be a
         * background job with no budget behind a read.
         */
        [toTextAction]: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { ticket?: string };
            const messages: Container[] = [];
            for await (const child of service.client.iterateChildren(envelope.containerId, { limit: 200 })) {
                if (child.type !== "rocketchat-message") {
                    continue;
                }
                messages.push(child);
                if (messages.length > maxRoomMessages) {
                    messages.shift();
                }
            }
            const parts: string[] = [];
            for (const message of messages) {
                const body = await service.client
                    .getContainerText(message.id, payload.ticket)
                    .then((answer) => answer.text)
                    .catch(() => "");
                if (body.trim()) {
                    parts.push(`${message.title || "(someone)"}: ${body.trim()}`);
                }
            }
            return { text: parts.join("\n") };
        },
        /**
         * What the chat **server** finds, past the window this instance has mirrored (ADR 0062).
         *
         * A room's history is fetched a page at a time and only when somebody asks for it, so
         * the platform's index holds what people have actually read and the rest of a room's years is
         * upstream. `chat.search` reaches it — the same search the RocketChat client's own magnifying
         * glass runs, with the same operators, because the text goes through untouched.
         *
         * The snippet is real text here, unlike mail's: RocketChat answers a search with the messages
         * themselves, so there is nothing more to fetch in order to quote them.
         */
        [searchAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readSearchInput(envelope);
            const container = await service.client.getContainer(envelope.containerId);
            // A server, a section or a room, and nothing else: refused before the owner's account is
            // signed in to, let alone listed (H3).
            scopeOf(container);
            const server = await serverOf(envelope.containerId);
            const source = await connect(server);
            source.log = (message, error) => logger.warn(message, error);
            try {
                // Only asked for when a listing is needed: a search inside one room knows its room.
                const listed = envelope.containerType === "rocketchat-channel" ? [] : await source.listRooms();
                const rooms = roomsToSearch(container, envelope.containerType, listed);
                const found: { room: ChatRoom; message: ChatMessage }[] = [];
                for (let start = 0; start < rooms.length; start += searchConcurrency) {
                    const wave = rooms.slice(start, start + searchConcurrency);
                    const answers = await Promise.all(
                        wave.map((room) => source.searchMessages(room, input.q, perRoomHits))
                    );
                    answers.forEach((messages, index) => {
                        for (const message of messages) {
                            // A join notice matching "deploy" because somebody is called deploy-bot is
                            // a row nobody wants, and the mirror does not store them either.
                            if (!message.system) {
                                found.push({ room: wave[index]!, message });
                            }
                        }
                    });
                }
                // Across rooms, newest first — the order a person reading results expects, and the one
                // the per-room answers cannot have between them.
                found.sort((left, right) => Date.parse(right.message.at) - Date.parse(left.message.at));
                const hits = found.slice(0, input.limit).map(({ room, message }) => ({
                    id: `${room.id}:${message.id}`,
                    title: titleOf(message),
                    snippet: snippetAround(message.markdown, input.q),
                    by: message.authorName || message.username,
                    at: message.at,
                    // The room's name travels with the hit so the result list can say where it was
                    // said without a request per row. Opaque to the platform, read by the plugin.
                    locator: { roomId: room.id, messageId: message.id, room: room.name }
                }));
                return {
                    hits,
                    // Two ways to be partial, and both are true statements: more matches than were
                    // asked for, or more rooms than were searched.
                    truncated: found.length > hits.length || listed.length > rooms.length
                };
            } finally {
                await source.close();
            }
        },

        /**
         * Mirror-on-demand: one message, fetched and filed because somebody clicked it (ADR 0062).
         *
         * Through the mirror's own writer, so what lands is threaded, quoted and attached exactly as
         * the same message would have been had somebody scrolled back to it — and idempotent, so a
         * message that is already here resolves to the container that already exists rather than a
         * second copy of it.
         */
        [mirrorAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readMirrorInput(envelope);
            const locator = (input.locator ?? {}) as { roomId?: unknown; messageId?: unknown };
            const roomId = typeof locator.roomId === "string" ? locator.roomId : undefined;
            const messageId = typeof locator.messageId === "string" ? locator.messageId : undefined;
            if (!roomId || !messageId) {
                throw new Error("A message can only be mirrored by room and message id");
            }
            const scope = await mirrorScope(envelope.containerId);
            const server = await serverOf(envelope.containerId);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            const containerId = await mirror.storeOne(server.id, roomId, messageId, scope);
            // Absent means it has gone upstream since the search, or that this account is not in that
            // room. The platform turns both into "no longer available", which is what the person who
            // clicked needs to be told.
            return containerId ? { containerId } : {};
        },

        /**
         * Posts a message to a channel — see `post` in `sending.ts` for the sending, and
         * {@link acceptDraft} for what happens to the draft it was written in (ADR 0025).
         */
        send: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as SendPayload;
            if (!payload.draftId) {
                return sendNow(context, envelope, payload);
            }
            // Accepted and answered at once; the courier is single-flight per draft, so two windows
            // asking, or a queued send arriving while the first is still going, are one message.
            return acceptDraft(context, courier, envelope, { ...payload, draftId: payload.draftId });
        },

        /** Rooms made or opened upstream, and mirrored back (`upstream-rooms.ts`). */
        startDirectMessage: (envelope: PluginRpcEnvelope) => upstreamRooms.startDirectMessage(context, envelope),
        createChannel: (envelope: PluginRpcEnvelope) => upstreamRooms.createChannel(context, envelope),
        createDiscussion: (envelope: PluginRpcEnvelope) => upstreamRooms.createDiscussion(context, envelope),

        /** What a person does to a message already in a room (`message-actions.ts`). */
        react: (envelope: PluginRpcEnvelope) => messageActions.react(context, envelope),
        interact: (envelope: PluginRpcEnvelope) => messageActions.interact(context, forms, envelope),

        /** Runs the slash command a draft starts with (ADR 0231, `forms.ts`). A person's press only. */
        runCommand: (envelope: PluginRpcEnvelope) => forms.runCommand(envelope),
        /** Presses something inside a draft's form. */
        formAction: (envelope: PluginRpcEnvelope) => forms.formAction(envelope),
        /** Submits a draft's form. */
        submitForm: (envelope: PluginRpcEnvelope) => forms.submitForm(envelope),
        /** The server's commands and the fields of their forms, for the agent to draft one (🟢). */
        "rocketchat.commands": (envelope: PluginRpcEnvelope) => forms.commands(envelope),
        "rocketchat.checkForm": (envelope: PluginRpcEnvelope) => forms.checkForm(envelope),
        "rocketchat.draftForm": (envelope: PluginRpcEnvelope) => forms.draftForm(envelope),
        "rocketchat.formSteps": (envelope: PluginRpcEnvelope) => forms.formSteps(envelope),

        /** Rewrites a message that has already been sent (`message-actions.ts`). */
        edit: (envelope: PluginRpcEnvelope) => messageActions.edit(context, envelope),

        /**
         * A room's newest page, for a room that has none.
         *
         * Called by the conversation when it is opened on a room nothing has been mirrored for. It is
         * **not** what scrolling to the top does any more, and it no longer fetches "the page above
         * what is here": since ADR 0069 a room is imported in one ordered pass, and there is no
         * operation that inserts an older message beside a newer one.
         *
         * Idempotent to the point of being a no-op on a room that already holds messages, which is
         * what keeps it safe for the agent to hold: importing discards before it writes, and a pull
         * operation must never be able to cost somebody a room (ADR 0035 — pull, never push, and
         * pulling is not destroying). Asking for more than the window is {@link reimport}, which the
         * manifest does not declare.
         */
        history: async (envelope: PluginRpcEnvelope) => {
            const room = await service.client.getContainer(envelope.containerId);
            if (room.type !== "rocketchat-channel") {
                throw new Error("history must be called on a channel");
            }
            const server = await serverOf(room.id);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            // `lastSync` is what "this room has been read" means everywhere else in this service
            // (`worthReading`, `queueFirstPages`), and it is written by the import itself.
            if (configText(room, "lastSync")) {
                const config = (room.config as Record<string, unknown> | null) ?? {};
                return { added: 0, reachedStart: config.reachedStart === true, cancelled: false };
            }
            return mirror.importRoom(server.id, room.id, { depth: "window" });
        },

        /**
         * This room again, from RocketChat, in the order it was said (ADR 0069).
         *
         * What "import more history" is: the mirrored messages are dropped and the room is written
         * again, oldest first. `full` walks back to the room's first message, paced and stoppable;
         * without it the account's configured window is what arrives.
         *
         * **Not in the manifest, on purpose.** An unlisted action costs `edit` and the agent has no
         * way to reach it at all, which is the right footing for the one operation in this plugin that
         * throws mirrored messages away before it replaces them.
         */
        reimport: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { full?: boolean };
            const room = await service.client.getContainer(envelope.containerId);
            if (room.type !== "rocketchat-channel") {
                throw new Error("reimport must be called on a channel");
            }
            if (jobs.isRunning(room.id)) {
                return { message: `${room.title} is already being imported` };
            }
            const depth = payload.full === true ? "full" : "window";
            const server = await serverOf(room.id);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            const running = mirror;

            void startImport(room, server.id, depth, running)
                .then((report) => {
                    logger.info(
                        `${report.cancelled ? "stopped importing" : "imported"} ${room.title}: ${report.added} messages` +
                            (report.reachedStart ? ", back to the start of the room" : "")
                    );
                })
                .catch((error: unknown) => {
                    logger.warn(`could not import ${room.title}`, error);
                });

            return {
                message:
                    depth === "full"
                        ? `Importing the whole of ${room.title} — this runs in the background`
                        : `Importing ${room.title}`
            };
        },

        /**
         * "I have read this room" — sent upstream, and then reflected on the container.
         *
         * Called by the conversation when it is opened, which is the whole of what a person does to
         * say they have read something. Both halves are needed and neither is enough on its own: the
         * badge in the rail is drawn from `config.unread`, so without the local write the count stays
         * up until the next poll; and the next poll reads the subscription back off the server, so
         * without the upstream call it comes straight back.
         *
         * Ordered upstream-first for that reason. A server that refuses leaves the count where it
         * was, which is the truth — the conversation is still unread everywhere else.
         *
         * The local half is the mirror's, in its queue (`ChatMirror.markRead`): written here from the
         * room as it was read on the way in, it put back the preview of every message that arrived
         * while RocketChat was being told.
         */
        read: async (envelope: PluginRpcEnvelope) => {
            const { channel: room, channelId } = await upstreamChannel(envelope.containerId, "read");
            const server = await serverOf(room.id);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.markRead(server, room.id, channelId);
            return { unread: 0 };
        },

        /**
         * A room from now back to its first message (ADR 0023).
         *
         * The exception to the rule that a mirror never has a sync-all path, and it stays an exception by
         * being asked for: it exists only as a context-menu item on one room, it pages at the speed a reader
         * would, and it can be stopped. Answered straight away — the fetch outlives the request, and what the
         * person watches is the room filling in.
         */
        fetchAll: async (envelope: PluginRpcEnvelope) => {
            const room = await service.client.getContainer(envelope.containerId);
            if (room.type !== "rocketchat-channel") {
                throw new Error("fetchAll must be called on a channel");
            }
            if (jobs.isRunning(room.id)) {
                return { message: `${room.title} is already being fetched` };
            }
            const server = await serverOf(room.id);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            const running = mirror;

            // No notification at the end of it. Since ADR 0053 nothing puts a line in somebody's
            // centre unless they asked for one in a workflow, and "your room finished fetching" was
            // precisely the sort of unasked-for line that decision is about. What the person watches
            // is the room filling in, which is a container update they are already subscribed to.
            void startImport(room, server.id, "full", running)
                .then((report) => {
                    logger.info(
                        `${report.cancelled ? "stopped fetching" : "fetched"} ${room.title}: ${report.added} messages` +
                            (report.reachedStart ? ", back to the start of the room" : "")
                    );
                })
                .catch((error: unknown) => {
                    logger.warn(`could not fetch the whole of ${room.title}`, error);
                });

            return { message: `Fetching ${room.title} — this runs in the background` };
        },

        /**
         * Whether this room is being imported, and how far it has got (ADR 0179).
         *
         * What the conversation asks, every couple of seconds while an import runs, so that it can
         * say so instead of taking every message the import writes as a change to draw. Answered from
         * this process's memory and nothing else — no platform call, no RocketChat call — because it
         * is asked on a timer. Not in the manifest, like `reimport`: it describes an operation the
         * agent cannot start.
         */
        importStatus: async (envelope: PluginRpcEnvelope) => {
            const progress = importing.get(envelope.containerId);
            return progress ? { running: true, ...progress } : { running: false };
        },

        /**
         * "Stop" — at the next pause, not mid-page.
         *
         * Nothing in a fetch is a transaction, so between pages is the only harmless place to give
         * up. What arrived stays, and starting again carries on from where it stopped.
         */
        stopFetching: async (envelope: PluginRpcEnvelope) => {
            const stopped = jobs.cancel(envelope.containerId);
            return { stopped, message: stopped ? "Stopping after the page in flight" : "Nothing is being fetched" };
        },

        /** "Check now", from any of this plugin's views. */
        refresh: async (envelope: PluginRpcEnvelope) => {
            const server = await serverOf(envelope.containerId);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.syncServer(server.id);
            return { refreshed: true, message: "Checked RocketChat for new messages" };
        },

        /**
         * A browser saying somebody is — or is no longer — at the keyboard, called on the server.
         *
         * What the rest of the server sees this account as follows it (`realtime.ts`): online while a
         * window says so, away once none has for a couple of minutes. Not in the manifest, so it costs
         * `edit` and the agent has no way to reach it: being "here" is a claim about a person.
         */
        presence: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { active?: boolean; client?: string };
            const server = await service.client.getContainer(envelope.containerId);
            if (server.type !== "rocketchat-server") {
                throw new Error("presence must be called on a server");
            }
            if (!realtimeEnabled) {
                return { presence: "unknown" };
            }
            const client = typeof payload.client === "string" && payload.client ? payload.client : "anonymous";
            return { presence: ensureRealtime(service.client).setActive(server.id, client, payload.active === true) };
        },

        /**
         * "Anna is typing…" for the other people in a room, called on the room.
         *
         * Best effort and never queued: an indicator that arrives late says something untrue. The
         * composer repeats it every few seconds while the text keeps changing and says "stopped" when
         * it does, which is what RocketChat's own clients do.
         */
        typing: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { on?: boolean; threadId?: string };
            const room = await service.client.getContainer(envelope.containerId);
            const channelId = configText(room, "channelId");
            if (room.type !== "rocketchat-channel" || !channelId) {
                throw new Error("typing must be called on a room");
            }
            const server = await serverOf(room.id);
            const sent =
                realtime?.typing(server.id, channelId, payload.on === true, payload.threadId || undefined) ?? false;
            return { sent };
        }
    }
});

await rpc.listening;
logger.info(`listening for platform calls on ${port}`);

/**
 * The tick: reconnect what is disconnected, then poll whatever the sockets are not carrying.
 *
 * A server with a live socket is skipped — it has already been told — except every `fullPassMs`,
 * because a listing knows things a message stream does not (see `fullPassMs`). A server without one,
 * for any reason at all, is polled exactly as it was before realtime existed, which is what makes
 * this safe to have: the socket is an optimisation, never the only way news arrives.
 */
async function tick(): Promise<void> {
    const running = (mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true }));
    if (!realtimeEnabled) {
        await running.syncAll();
        return;
    }
    const sockets = ensureRealtime(service.client);
    await sockets.reconcile();
    await running.syncAll((server) => {
        const due = (lastFullPass.get(server.id) ?? 0) + fullPassMs <= Date.now();
        if (!sockets.isLive(server.id) || due) {
            lastFullPass.set(server.id, Date.now());
            return false;
        }
        return true;
    });
}

const timer = setInterval(() => {
    void tick().catch((error: unknown) => {
        logger.warn("a scheduled mirror pass failed", error);
    });
}, pollMs);

/**
 * Every unsent draft, picked up: a restart's worth now, and once a minute after — which is what makes
 * a request outlive this process as well as the window that made it.
 */
const courierMs = Number(process.env.ROCKETCHAT_COURIER_MS ?? 60_000);
function sweepDrafts(): void {
    void courier.sweep().catch((error: unknown) => logger.warn("could not look for unsent drafts", error));
}
setTimeout(sweepDrafts, 5_000).unref();
const courierTimer = setInterval(sweepDrafts, courierMs);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        clearInterval(timer);
        clearInterval(courierTimer);
        courier.close();
        realtime?.stop();
        // A whole-room fetch outlives the request that started it; without this the process waits
        // for one that may have an hour left. What it stored stays stored, and the same menu item
        // picks it up where it stopped.
        jobs.cancelAll();
        void rpc.close();
        service.stop();
    });
}
