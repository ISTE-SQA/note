import {
    BulkJobs,
    definePluginService,
    mirrorAction,
    readMirrorInput,
    readSearchInput,
    searchAction,
    serveRpc,
    snippetAround,
    toTextAction,
    type Logger
} from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { ChatMirror, roomsToSearch, saysSomething, titleOf, type ImportProgress } from "./mirror.js";
import { watchHeap } from "./heap-watch.js";
import { ChatRealtime } from "./realtime.js";
import { DraftCourier, readSendingState, type SendRequest, type Sending, type UploadProgress } from "./courier.js";
import { RocketChatSource } from "./rocketchat.js";
import { readSettings, type ChatMessage, type ChatRoom } from "./source.js";
import { findAction, readBlocks, type UiAnswer } from "../src/lib/uikit.js";
import { formHandlers } from "./forms.js";

/**
 * The RocketChat plugin's backend service (D9, §7.7).
 *
 * The second one, and it is short because the first one paid for the road: accounts, secrets, content
 * writes and the RPC proxy all came with ADR 0010, so what is left here is RocketChat's own API and
 * the loop around it.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[chat] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[chat] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[chat] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[chat] ${message}`, meta ?? "")
};

// The one record a heap that fills leaves of what filled it (`heap-watch.ts`).
watchHeap(logger);

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
/** Per-service rather than shared; see the same line in the mail service for why. */
const token = process.env.ROCKETCHAT_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.ROCKETCHAT_SERVICE_PORT ?? 4312);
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

if (!token) {
    logger.error(
        "ROCKETCHAT_SERVICE_TOKEN is not set. Issue one with `npm run plugin:token dev.note.rocketchat` " +
            "and put it in .env as ROCKETCHAT_SERVICE_TOKEN."
    );
    process.exit(1);
}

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
        if (event.change !== "created" && event.change !== "updated") {
            return;
        }
        const container = await client.getContainer(event.containerId).catch(() => undefined);
        if (container?.type === "rocketchat-server") {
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

/** A signed-in source for one server container, from its own config and its own secrets. */
async function connect(server: Container): Promise<RocketChatSource> {
    const secrets = await service.client.getSecrets(server.id);
    return new RocketChatSource(readSettings((server.config as Record<string, unknown>) ?? {}, secrets));
}

function textAt(container: Container, key: string): string {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    return typeof config[key] === "string" ? (config[key] as string) : "";
}

/**
 * The container the mirror keeps for one upstream room, found by the id it files under `channelId`.
 *
 * Called straight after a sync by everything that makes a room upstream — a direct message, a
 * channel, a discussion — because "it exists on the server" is not yet an answer the browser can
 * open. Undefined is a real answer and not a failure: the room is there, and the subscription this
 * pass read may simply not have carried it yet.
 */
async function roomContainer(serverId: string, upstreamRoomId: string): Promise<string | undefined> {
    for await (const section of service.client.iterateChildren(serverId)) {
        if (section.type !== "rocketchat-group") {
            continue;
        }
        for await (const room of service.client.iterateChildren(section.id)) {
            if (textAt(room, "channelId") === upstreamRoomId) {
                return room.id;
            }
        }
    }
    return undefined;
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
    const channelId = textAt(room, "channelId");
    if (!channelId) {
        return;
    }
    mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
    const reading = mirror.syncOneRoom(serverId, channelId).catch((error: unknown) => {
        logger.warn(`could not read back what was just written to ${room.title}`, error);
    });
    await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, echoWaitMs).unref())]);
}

/** A file the browser has already put in the platform: an attachment, or a rendered export (D13). */
interface OutboundFile {
    blobId: string;
    /** The container the blob is reached through — what the ACL guard checks. */
    containerId: string;
    filename: string;
    contentType: string;
}

/** How far above a file its channel can sit: the message it was posted in, and room for a change. */
const ATTACHMENT_DEPTH = 8;

/**
 * Whether the person this call is running for may post this file at all.
 *
 * The platform checks the container the envelope names — the channel — and nothing else in the
 * payload, while this service's token answers `edit` for any container of a type it declares,
 * whoever owns it (ADR 0010). So a `containerId` in an attachment is not a permission, and naming a
 * stranger's file here would once have posted it into a channel of the caller's choosing (security
 * audit 2026-09-07, M2).
 *
 * Two ways to be allowed: the person owns it, which by ADR 0112 is the whole of their own space and
 * covers both a file already in their tree and an export the composer just made for them; or it is
 * already inside the channel being posted to, which whoever may act on that channel can read. A
 * parent that cannot be read ends the walk as a refusal — the question is whether the file is
 * demonstrably reachable, and an unreadable ancestor does not demonstrate it.
 */
async function mayPost(container: Container, envelope: PluginRpcEnvelope): Promise<boolean> {
    if (container.ownerId === envelope.userId) {
        return true;
    }
    let parentId = container.parentId;
    for (let hop = 0; parentId !== null && hop < ATTACHMENT_DEPTH; hop += 1) {
        if (parentId === envelope.containerId) {
            return true;
        }
        try {
            parentId = (await service.client.getContainer(parentId)).parentId;
        } catch {
            return false;
        }
    }
    return false;
}

/** What the composer sends. `draftId` and `written` are the as-written half (ADR 0025). */
interface SendPayload {
    markdown?: string;
    threadId?: string;
    attachments?: OutboundFile[];
    /** The draft this message was written in. Present means the draft becomes the message. */
    draftId?: string;
    /** The draft's text as it was written, embeds and all — what Note shows once it has been sent. */
    written?: string;
}

/**
 * Posts a message to a channel, with whatever the composer could not say in text attached.
 *
 * Called on the **channel**, so the platform's permission check is about the container the person
 * is looking at. As with mail, the agent has no route here: there is no send tool, and §8's rule is
 * kept by absence rather than by a check.
 *
 * `attachments` are blobs the platform already holds — an export the composer asked for, or a file
 * that was already in the tree. They are read back through the platform (never from object storage,
 * which this service has no credential for) and uploaded to RocketChat. The first upload carries the
 * text, so a message and the picture it is about arrive together rather than as two entries with
 * somebody else's sentence between them.
 *
 * Answers every upstream id it made, first the one carrying the text: each attachment after the first
 * is a message of its own in RocketChat.
 */
async function post(
    envelope: PluginRpcEnvelope,
    payload: SendPayload
): Promise<{ channel: Container; server: Container; posted: string[] }> {
    const channel = await service.client.getContainer(envelope.containerId);
    if (channel.type !== "rocketchat-channel") {
        throw new Error("send must be called on a channel");
    }
    const channelId = textAt(channel, "channelId");
    if (!channelId) {
        throw new Error("That channel has no upstream id");
    }
    const server = await serverOf(channel.id);
    const source = await connect(server);
    const markdown = payload.markdown ?? "";
    const attachments = payload.attachments ?? [];
    const posted: string[] = [];
    try {
        if (attachments.length === 0) {
            const id = await source.send(channelId, markdown, { threadId: payload.threadId });
            if (id) {
                posted.push(id);
            }
        } else {
            for (const [index, attachment] of attachments.entries()) {
                const holder = await service.client.getContainer(attachment.containerId);
                if (!(await mayPost(holder, envelope))) {
                    logger.warn(
                        `refused attachment ${attachment.containerId}: not ${envelope.userId}'s to post in ${channel.id}`
                    );
                    throw new Error("That attachment is not yours to send.");
                }
                const content = await service.client.readBlob(attachment.blobId, attachment.containerId);
                const id = await source.upload(
                    channelId,
                    { filename: attachment.filename, contentType: attachment.contentType, content },
                    { markdown: index === 0 ? markdown : undefined, threadId: payload.threadId }
                );
                if (id) {
                    posted.push(id);
                }
            }
        }
    } finally {
        await source.close();
    }
    return { channel, server, posted };
}

/** A send with no draft behind it: posted, read back, and answered with the container it became. */
async function sendNow(envelope: PluginRpcEnvelope, payload: SendPayload): Promise<Record<string, unknown>> {
    const { channel, server, posted } = await post(envelope, payload);
    // Straight back for the message that was just posted, so it appears where it was typed rather
    // than up to a poll interval later.
    await echo(server.id, channel);
    // And *which* container it became, for a caller that wants to point at it afterwards — the
    // calendar's guest list says "Invited at 09:12" and opens the message. Undefined is a fine answer:
    // the send happened either way, and the mirror may simply not have it yet.
    const found = posted.length > 0 ? await messageContainers(channel.id, posted.slice(0, 1)) : new Map();
    const containerId = found.get(posted[0] ?? "")?.id;
    return { sent: true, ...(containerId ? { containerId } : {}) };
}

/**
 * The parts of a request after the `already` posted ones, posted to the draft's room — the courier's
 * half of {@link post}, which has no request in flight to ask about permissions: those were settled
 * when the request was accepted (`acceptDraft`).
 *
 * A plain message goes under the request's own id, so a second attempt can find it. Each upload is
 * recorded as it goes, because an upload cannot carry an id and a retry has to know where to resume.
 */
async function postParts(
    draft: Container,
    request: SendRequest,
    already: string[],
    onPosted: (ids: string[]) => Promise<void>,
    upload?: UploadProgress
): Promise<string[]> {
    if (!draft.parentId) {
        throw new Error("That draft is in no room");
    }
    const channel = await service.client.getContainer(draft.parentId);
    const channelId = textAt(channel, "channelId");
    if (channel.type !== "rocketchat-channel" || !channelId) {
        throw new Error("That draft's room has no upstream id");
    }
    const server = await serverOf(channel.id);
    const source = await connect(server);
    const posted = [...already];
    try {
        const attachments = request.attachments ?? [];
        if (attachments.length === 0) {
            if (posted.length === 0) {
                const id = await source.send(channelId, request.markdown, {
                    threadId: request.threadId,
                    id: request.messageId
                });
                posted.push(id ?? request.messageId);
            }
        } else {
            for (const [index, attachment] of attachments.entries()) {
                if (index < posted.length) {
                    continue;
                }
                const options = { markdown: index === 0 ? request.markdown : undefined, threadId: request.threadId };
                const earlier = upload?.stored?.index === index ? upload.stored : undefined;
                if (earlier) {
                    // Stored by an attempt that did not hear how the posting went. Posted, if a message
                    // carries it; confirmed now if not — the bytes are already there.
                    const carrying = await source.messageCarrying(channelId, earlier.fileId, earlier.at);
                    if (carrying) {
                        posted.push(carrying);
                        await onPosted([...posted]);
                        continue;
                    }
                }
                let fileId = earlier?.fileId;
                if (!fileId) {
                    const content = await service.client.readBlob(attachment.blobId, attachment.containerId);
                    fileId = await source.store(channelId, {
                        filename: attachment.filename,
                        contentType: attachment.contentType,
                        content
                    });
                    await upload?.onStored({ index, fileId, at: new Date().toISOString() });
                }
                const id = await source.confirm(channelId, fileId, options);
                posted.push(id ?? "");
                await onPosted([...posted]);
            }
        }
    } finally {
        await source.close();
    }
    return posted.filter((id) => id !== "");
}

/** Every unsent draft on the platform, for {@link courier}'s sweep. */
async function* everyDraft(): AsyncIterable<Container> {
    yield* service.client.iterateByType("rocketchat-draft");
}

const courier = new DraftCourier({
    logger,
    key: token,
    getDraft: (draftId) => service.client.getContainer(draftId).catch(() => undefined),
    async writeSending(draftId: string, sending: Sending) {
        // Over what the draft says *now*, and replacing `sending` whole, so a cleared error is cleared.
        const current = await service.client.getContainer(draftId);
        await service.client.updateContainer(draftId, { config: { ...configOf(current), sending } });
    },
    listDrafts: everyDraft,
    post: postParts,
    async exists(draft, messageId) {
        const server = await serverOf(draft.id);
        const source = await connect(server);
        try {
            return (await source.fetchMessage(messageId)) !== undefined;
        } finally {
            await source.close();
        }
    },
    async handOver(draft, request, posted) {
        if (!draft.parentId) {
            return;
        }
        const channel = await service.client.getContainer(draft.parentId);
        const server = await serverOf(channel.id);
        const payload: SendPayload = {
            markdown: request.markdown,
            threadId: request.threadId,
            draftId: draft.id,
            ...(request.written !== undefined ? { written: request.written } : {})
        };
        // Straight back for the message just posted, so it appears where it was typed rather than up
        // to a poll interval later.
        await echo(server.id, channel).catch((error: unknown) =>
            logger.warn("could not read a sent message back", error)
        );
        const adopted = await handOver(channel, draft.id, posted, payload);
        if (!adopted) {
            // The read-back has not got there yet. Tried again in the background, and by the sweep
            // after that: the send has happened, and nobody is waiting on the tidying.
            void adoptLater(channel, draft.id, posted, payload);
        }
    }
});

/**
 * **A person asked for this draft to be sent; from here it is this service's** (ADR 0025 §5).
 *
 * Checked against the request the platform authorised — the draft is in this room, every attachment is
 * one this person may post — then recorded on the draft and answered at once. The posting, the
 * retrying and the hand-over are {@link courier}'s, and none of them needs the window that asked.
 */
async function acceptDraft(
    envelope: PluginRpcEnvelope,
    payload: SendPayload & { draftId: string }
): Promise<Record<string, unknown>> {
    const draft = await service.client.getContainer(payload.draftId).catch(() => undefined);
    if (!draft || draft.deletedAt) {
        // Sent already — by another window, or by an earlier attempt whose answer was lost.
        return { sent: true, already: true };
    }
    if (draft.type !== "rocketchat-draft" || draft.parentId !== envelope.containerId) {
        throw new Error("That draft does not belong to this room.");
    }
    const current = readSendingState(draft);
    const markdown = payload.markdown;
    const attachments = payload.attachments ?? [];
    if (!current?.messageIds?.length && markdown === undefined && attachments.length === 0) {
        // A shell from before the courier asking only for the tidying of something never posted.
        return { accepted: false };
    }
    for (const attachment of attachments) {
        const holder = await service.client.getContainer(attachment.containerId);
        if (!(await mayPost(holder, envelope))) {
            logger.warn(
                `refused attachment ${attachment.containerId}: not ${envelope.userId}'s to post in ${draft.parentId}`
            );
            throw new Error("That attachment is not yours to send.");
        }
    }
    await courier.accept(draft, {
        markdown: markdown ?? current?.sent ?? "",
        ...(payload.threadId ? { threadId: payload.threadId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(payload.written !== undefined ? { written: payload.written } : {}),
        requestedBy: envelope.userId ?? ""
    });
    return { accepted: true };
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

/**
 * The containers the mirror made for these upstream ids, looked for from the newest end of the room.
 *
 * Newest first because that is where something just sent is: walking from the oldest message of a
 * room with eight thousand in it, a fixed budget runs out long before it gets there.
 */
async function messageContainers(roomId: string, ids: string[]): Promise<Map<string, Container>> {
    const wanted = new Set(ids);
    const found = new Map<string, Container>();
    let after: string | undefined;
    for (let page = 0; page < 4 && found.size < wanted.size; page += 1) {
        const listed = await service.client.listChildren(roomId, { dir: "desc", limit: 250, after });
        for (const child of listed.items) {
            const id = textAt(child, "messageId");
            if (wanted.has(id)) {
                found.set(id, child);
            }
        }
        if (!listed.nextCursor) {
            break;
        }
        after = listed.nextCursor;
    }
    return found;
}

/**
 * A hand-over that has finished — `containerId` is the message the draft became, when that is known —
 * or `undefined` while the mirror does not have the message yet.
 */
type HandedOver = { containerId?: string } | undefined;

/** The hand-over running for each draft, so two never interleave. */
const handingOver = new Map<string, Promise<HandedOver>>();

/**
 * {@link adopt}, one at a time per draft.
 *
 * Three things can start one: the send itself, its background retries ({@link adoptLater}), and a window
 * that sees the message already in the room with the draft still waiting on it. The last exists because
 * the retries end: on 2026-10-13 a direct message's mirror took two minutes behind the rate limiter, the
 * retries gave up fourteen seconds before it arrived, and the draft stayed at the bottom of the room —
 * under a message sent six hours later — with the message it had become hidden behind it.
 */
function handOver(channel: Container, draftId: string, posted: string[], payload: SendPayload): Promise<HandedOver> {
    const before = handingOver.get(draftId) ?? Promise.resolve(undefined);
    const run = before
        .catch(() => undefined)
        .then(() => adopt(channel, draftId, posted, payload))
        .finally(() => {
            if (handingOver.get(draftId) === run) {
                handingOver.delete(draftId);
            }
        });
    handingOver.set(draftId, run);
    return run;
}

/** The message container the draft became, or undefined when the mirror does not have it yet. */
async function adopt(channel: Container, draftId: string, posted: string[], payload: SendPayload): Promise<HandedOver> {
    // Read again rather than trusted from whoever started this: an earlier hand-over may have finished.
    const draft = await service.client.getContainer(draftId).catch(() => undefined);
    if (!draft || draft.deletedAt) {
        return {};
    }
    const sending = (configOf(draft).sending as Record<string, unknown> | undefined) ?? {};
    if (typeof sending.adoptedAs === "string" && sending.adoptedAs) {
        // Handed over, and kept only for what it still holds.
        return { containerId: sending.adoptedAs };
    }
    const written = payload.written;
    if (posted.length === 0 || written === undefined) {
        // Nothing to become: RocketChat named no message, or the caller did not say what was written.
        // The draft has been sent either way, and a draft left behind would be sent again.
        await service.client.deleteContainer(draft.id).catch(() => undefined);
        return {};
    }
    const found = await messageContainers(channel.id, posted);
    const primary = found.get(posted[0]!);
    if (!primary) {
        return undefined;
    }
    // What is embedded in the draft goes first, while nothing has been taken away yet: a container
    // that cannot move stays in the draft, and so does the draft, rather than being deleted with it.
    let stranded = 0;
    const moved = new Set<string>();
    for await (const child of service.client.iterateChildren(draft.id)) {
        try {
            await service.client.moveContainer(child.id, { parentId: primary.id });
            moved.add(child.id);
        } catch (error) {
            stranded += 1;
            logger.warn(`could not move ${child.type} ${child.id} from a sent draft into its message`, error);
        }
    }
    // The body before the config: the config change is what an open conversation hears, and it
    // should find the words already written when it reads them.
    await service.client.writeContent(primary.id, written, "replace");
    const rest = posted.slice(1);
    await service.client.updateContainer(primary.id, {
        config: {
            ...configOf(primary),
            hasFile: false,
            hasText: saysSomething(written),
            written,
            // What RocketChat was sent for it, the text the first upstream message carries.
            sent: payload.markdown ?? (typeof sending.sent === "string" ? sending.sent : ""),
            ...(rest.length > 0 ? { alsoMessageIds: rest } : {})
        }
    });
    // The pictures RocketChat was sent, which the mirror stored as files under the message — not a
    // file that was in the draft and has just moved here — and the upload-only messages after the
    // first, which are all this one now.
    for await (const child of service.client.iterateChildren(primary.id)) {
        if (child.type === "file" && !moved.has(child.id)) {
            await service.client.deleteContainer(child.id);
        }
    }
    for (const [id, message] of found) {
        if (id !== posted[0]) {
            await service.client.deleteContainer(message.id);
        }
    }
    // Which message it became, on the draft itself, before it goes — or instead, when it has to stay
    // to hold what could not move. Whatever brings this draft back afterwards — a restore, a stale
    // copy — every window then reads it as that message and never as one still on its way, which
    // would draw the message again as the newest in the room (`finished` in `src/lib/outgoing.ts`).
    await service.client
        .updateContainer(draft.id, {
            config: { ...configOf(draft), sending: { ...sending, messageIds: posted, adoptedAs: primary.id } }
        })
        .catch((error: unknown) => logger.warn("could not mark a draft as handed over", error));
    if (stranded > 0) {
        return { containerId: primary.id };
    }
    await service.client.deleteContainer(draft.id);
    return { containerId: primary.id };
}

/**
 * {@link adopt}, retried for a while — a room busy with an import, or a mirror waiting on the rate
 * limiter, can take minutes to file a message. Not for ever: a window that finds the message in the
 * room with the draft still waiting finishes it (`finishHandOver`), which also covers a restart.
 */
async function adoptLater(channel: Container, draftId: string, posted: string[], payload: SendPayload): Promise<void> {
    for (const wait of [2_000, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000]) {
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
        try {
            if (await handOver(channel, draftId, posted, payload)) {
                return;
            }
        } catch (error) {
            logger.warn(`could not turn draft ${draftId} into the message it became`, error);
            return;
        }
    }
    logger.warn(`the message draft ${draftId} became never arrived; the draft stays`);
}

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
const forms = formHandlers({ client: service.client, logger, serverOf, connect, echo });

const rpc = serveRpc({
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
         * A room's history is fetched a page at a time and only when somebody asks for it (§7.7), so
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
            const server = await serverOf(envelope.containerId);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            const containerId = await mirror.storeOne(server.id, roomId, messageId);
            // Absent means it has gone upstream since the search, or that this account is not in that
            // room. The platform turns both into "no longer available", which is what the person who
            // clicked needs to be told.
            return containerId ? { containerId } : {};
        },

        /**
         * Posts a message to a channel — see {@link post} for the sending, and {@link acceptDraft} for
         * what happens to the draft it was written in (ADR 0025).
         */
        send: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as SendPayload;
            if (!payload.draftId) {
                return sendNow(envelope, payload);
            }
            // Accepted and answered at once; the courier is single-flight per draft, so two windows
            // asking, or a queued send arriving while the first is still going, are one message.
            return acceptDraft(envelope, { ...payload, draftId: payload.draftId });
        },

        /**
         * "Start a chat with this person" — the direct room, opened upstream and mirrored back.
         *
         * Called on a **person** container. `im.create` is idempotent, so pressing the button twice
         * reaches the same conversation rather than making a second one; the sync afterwards is what
         * turns that room into a container the shell can open, and the answer is that container's id
         * so the browser can go straight there instead of hunting for it in the tree.
         */
        startDirectMessage: async (envelope: PluginRpcEnvelope) => {
            const person = await service.client.getContainer(envelope.containerId);
            if (person.type !== "rocketchat-user") {
                throw new Error("startDirectMessage must be called on a person");
            }
            const username = textAt(person, "username");
            if (!username) {
                throw new Error("That person has no handle");
            }
            const server = await serverOf(person.id);
            const source = await connect(server);
            let roomId: string;
            try {
                roomId = await source.openDirect(username);
            } finally {
                await source.close();
            }
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.syncServer(server.id);

            // The room the mirror has just made (or already had), found by the upstream id it keeps.
            // Upstream knowing about it while this pass did not see it is a subscription that has not
            // landed yet, and the caller gets that truth rather than an id that is not one.
            return { roomId, containerId: await roomContainer(server.id, roomId) };
        },

        /**
         * Makes a channel — the one room somebody starts from nothing (§7.7).
         *
         * Called on the **server**, because that is what the permission question is about: making a
         * room is an act on the account, not on any room in it. The mirror pass afterwards is what
         * turns it into a container, and the answer is that container's id so the client can select
         * the room it just made instead of waiting for the next pass to put it in the rail.
         *
         * Not offered to the agent, and not by accident: §8's rule is that it may draft and never
         * act on somebody else's system, and a channel appearing in a company's RocketChat is about
         * as visible an act as this plugin has. There is no capability and no tool — the door is a
         * button a person presses.
         */
        createChannel: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as {
                name?: string;
                private?: boolean;
                topic?: string;
                members?: string[];
            };
            const server = await service.client.getContainer(envelope.containerId);
            if (server.type !== "rocketchat-server") {
                throw new Error("createChannel must be called on a server");
            }
            const name = (payload.name ?? "").trim();
            if (!name) {
                throw new Error("A channel needs a name");
            }
            const source = await connect(server);
            let roomId: string;
            try {
                roomId = await source.createChannel({
                    name,
                    private: payload.private === true,
                    topic: payload.topic?.trim() || undefined,
                    members: payload.members?.filter((entry) => entry.trim().length > 0)
                });
            } finally {
                await source.close();
            }
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.syncServer(server.id);
            return { roomId, containerId: await roomContainer(server.id, roomId) };
        },

        /**
         * Starts a discussion under a room — the tangent that would otherwise take the channel over.
         *
         * Called on the **channel** it hangs off, which is both the permission question and half the
         * arguments: `prid` is that room's upstream id. `parentMessageId` is optional and is what
         * makes "start a discussion about *this* message" different from starting one about nothing —
         * RocketChat marks the message, so the channel keeps a pointer to where the conversation went.
         *
         * A discussion under a discussion is refused here rather than upstream, because RocketChat's
         * own answer to it is a 400 with a message nobody can act on.
         */
        createDiscussion: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as {
                name?: string;
                message?: string;
                parentMessageId?: string;
                members?: string[];
            };
            const room = await service.client.getContainer(envelope.containerId);
            if (room.type !== "rocketchat-channel") {
                throw new Error("createDiscussion must be called on a channel");
            }
            const channelId = textAt(room, "channelId");
            if (!channelId) {
                throw new Error("That channel has no upstream id");
            }
            if (textAt(room, "parentRoomId")) {
                throw new Error("A discussion cannot hang off another discussion");
            }
            const name = (payload.name ?? "").trim();
            if (!name) {
                throw new Error("A discussion needs a name");
            }
            const server = await serverOf(room.id);
            const source = await connect(server);
            let roomId: string;
            try {
                roomId = await source.createDiscussion({
                    parentRoomId: channelId,
                    name,
                    parentMessageId: payload.parentMessageId?.trim() || undefined,
                    message: payload.message?.trim() || undefined,
                    members: payload.members?.filter((entry) => entry.trim().length > 0)
                });
            } finally {
                await source.close();
            }
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.syncServer(server.id);
            return { roomId, containerId: await roomContainer(server.id, roomId) };
        },

        /**
         * Adds or removes this account's reaction, from the message it is called on.
         *
         * A reaction is a write to somebody else's system like any other, so it goes the same way a
         * message does: through the platform, which checks that this user may edit the container,
         * and never from the browser (D4).
         */
        react: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { emoji?: string; on?: boolean };
            const message = await service.client.getContainer(envelope.containerId);
            if (message.type !== "rocketchat-message") {
                throw new Error("react must be called on a message");
            }
            const messageId = textAt(message, "messageId");
            const emoji = payload.emoji ?? "";
            if (!messageId || !emoji) {
                throw new Error("A reaction needs a message and an emoji");
            }
            const server = await serverOf(message.id);
            const source = await connect(server);
            try {
                await source.react(messageId, emoji, payload.on !== false);
            } finally {
                await source.close();
            }
            const room = message.parentId ? await service.client.getContainer(message.parentId) : undefined;
            if (room) {
                await echo(server.id, room);
            }
            return { reacted: true };
        },

        /**
         * Presses a button, or picks from a menu, that an app drew in the message it is called on — a
         * vote in a poll (ADR 0230).
         *
         * Called on the **message**, so the platform checks this person may edit it, as for `react`.
         * The press is then checked against the blocks this mirror **stored** (`findAction`): what is
         * pressed is something that was shown, and the app RocketChat is told about is the one those
         * blocks name, never one the browser supplied.
         *
         * Not deferrable, deliberately: a vote cast three days late, against a poll that may have
         * closed, is not the act somebody performed. Offline, it fails and says so.
         *
         * Answers with what the app wanted: nothing more (`done`, and the message it rewrote is read
         * back at once, as a send is), a dialog this client does not draw (`view`), or a refusal.
         *
         * **A refusal is an answer, not a throw.** The platform turns every error a service raises into
         * "the service refused that action" (`registry.ts`), and "this poll is closed" or "that app is
         * not installed" is the whole of what the person needs to hear. So the app's words — and
         * RocketChat's, when the app is not there — come back as `refused`, for the browser to say.
         */
        interact: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { blockId?: unknown; actionId?: unknown; value?: unknown };
            const message = await service.client.getContainer(envelope.containerId);
            if (message.type !== "rocketchat-message") {
                throw new Error("interact must be called on a message");
            }
            const messageId = textAt(message, "messageId");
            const blockId = typeof payload.blockId === "string" ? payload.blockId : "";
            const actionId = typeof payload.actionId === "string" ? payload.actionId : "";
            const value = typeof payload.value === "string" ? payload.value : undefined;
            const action = findAction(readBlocks(configOf(message).blocks), { blockId, actionId, value });
            if (!messageId) {
                throw new Error("That message has no upstream id");
            }
            if (!action) {
                return { refused: "That is no longer in the message. It may have changed since it was drawn." };
            }
            const room = message.parentId ? await service.client.getContainer(message.parentId) : undefined;
            const roomId = room ? textAt(room, "channelId") : "";
            if (!room || !roomId) {
                throw new Error("That message is not in a mirrored room");
            }
            const server = await serverOf(message.id);
            const source = await connect(server);
            let answer: UiAnswer;
            try {
                answer = await source.interact({ ...action, roomId, messageId });
            } catch (error) {
                return { refused: error instanceof Error ? error.message : "The app did not take that." };
            } finally {
                await source.close();
            }
            if (answer.kind === "error") {
                return { refused: answer.message };
            }
            await echo(server.id, room);
            if (answer.kind === "view") {
                // A form opened from a message ("Add an option") is held by a draft like a command's
                // (ADR 0231), so it can be filled in, kept and submitted here.
                const made = await forms
                    .draftForPress(room, textAt(message, "threadId"), answer)
                    .catch((error: unknown) => {
                        logger.warn("could not keep an app's form as a draft", error);
                        return undefined;
                    });
                return made ? { form: made.draftId } : { view: answer.surface };
            }
            return { done: true };
        },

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

        /**
         * Rewrites a message that has already been sent — what ↑ in an empty box starts.
         *
         * Called on the **message**, so the platform checks that this person may edit that container
         * before a byte leaves for RocketChat, exactly as `react` does. Whether the *server* will have
         * it is a separate question with a separate answer — its own setting, its own clock — and it
         * is left to the server: what comes back from a refusal is what the person is told, because a
         * rule about somebody else's system is not one this end should be paraphrasing.
         */
        edit: async (envelope: PluginRpcEnvelope) => {
            // `written` is the corrected text as written, for a message sent from Note (ADR 0025).
            const payload = (envelope.payload ?? {}) as { markdown?: string; written?: string };
            const message = await service.client.getContainer(envelope.containerId);
            if (message.type !== "rocketchat-message") {
                throw new Error("edit must be called on a message");
            }
            const messageId = textAt(message, "messageId");
            const markdown = payload.markdown ?? "";
            if (!messageId) {
                throw new Error("That message has no upstream id");
            }
            if (!markdown.trim()) {
                // Deliberately not a delete. Emptying the box and pressing Enter is a slip, and the
                // gesture that removes a message should be the one that says so.
                throw new Error("An edited message cannot be empty");
            }
            const room = message.parentId ? await service.client.getContainer(message.parentId) : undefined;
            const channelId = room ? textAt(room, "channelId") : "";
            if (!channelId) {
                throw new Error("That message is not in a mirrored room");
            }
            const server = await serverOf(message.id);
            const source = await connect(server);
            try {
                await source.edit(channelId, messageId, markdown);
            } finally {
                await source.close();
            }
            // A message that shows what was written goes on doing so: both halves are updated before
            // the read-back, so the mirror recognises the edit as this one (`sent`) and keeps the words.
            if (payload.written !== undefined && typeof configOf(message).written === "string") {
                await service.client.writeContent(message.id, payload.written, "replace");
                await service.client.updateContainer(message.id, {
                    config: { ...configOf(message), written: payload.written, sent: markdown }
                });
            }
            // Back at once, so the transcript shows the new text where the old one was rather than at
            // the next poll — the same reason `send` syncs.
            if (room) {
                await echo(server.id, room);
            }
            return { edited: true };
        },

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
            if (textAt(room, "lastSync")) {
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
            const room = await service.client.getContainer(envelope.containerId);
            if (room.type !== "rocketchat-channel") {
                throw new Error("read must be called on a channel");
            }
            const channelId = textAt(room, "channelId");
            if (!channelId) {
                throw new Error("That channel has no upstream id");
            }
            const server = await serverOf(room.id);
            mirror ??= new ChatMirror({ client: service.client, logger, firstPages: true });
            await mirror.markRead(server, room.id, channelId);
            return { unread: 0 };
        },

        /**
         * A room from now back to its first message (ADR 0023).
         *
         * The exception to §7.7's "never a sync-all path", and it stays an exception by being asked
         * for: it exists only as a context-menu item on one room, it pages at the speed a reader
         * would, and it can be stopped. Answered straight away — the fetch outlives the request, and
         * what the person watches is the room filling in.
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
            const channelId = textAt(room, "channelId");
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
