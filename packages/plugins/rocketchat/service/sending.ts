/**
 * The send path (ADR 0025): a message posted from the composer, and a draft's send — accepted, posted
 * by the courier, and handed over to the message it became.
 *
 * A module of its own because it is one sub-protocol with its own state (the hand-overs in flight)
 * and its own rules about who may post which file; the service entry only routes `send` here and
 * runs the courier's sweep.
 */
import { ownedOrUnder } from "@note/plugin-sdk-server";
import { configOf, configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { saysSomething } from "./mirror/messages.js";
import {
    DraftCourier,
    readSendingState,
    type CourierDeps,
    type SendRequest,
    type Sending,
    type UploadProgress
} from "./courier.js";
import type { RocketChatSource } from "./rocketchat.js";
import type { ServiceContext } from "./service-context.js";

/** A file the browser has already put in the platform: an attachment, or a rendered export. */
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
async function mayPost(ctx: ServiceContext, container: Container, envelope: PluginRpcEnvelope): Promise<boolean> {
    return ownedOrUnder(ctx.client, container, envelope, ATTACHMENT_DEPTH);
}

/** What the composer sends. `draftId` and `written` are the as-written half (ADR 0025). */
export interface SendPayload {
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
 * is looking at. As with mail, the agent has no route here: there is no send tool, and the rule that it
 * never sends is kept by absence rather than by a check.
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
    ctx: ServiceContext,
    envelope: PluginRpcEnvelope,
    payload: SendPayload
): Promise<{ channel: Container; server: Container; posted: string[] }> {
    const { channel, channelId } = await ctx.upstreamChannel(envelope.containerId, "send");
    const server = await ctx.serverOf(channel.id);
    const source = await ctx.connect(server);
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
                const holder = await ctx.client.getContainer(attachment.containerId);
                if (!(await mayPost(ctx, holder, envelope))) {
                    ctx.logger.warn(
                        `refused attachment ${attachment.containerId}: not ${envelope.userId}'s to post in ${channel.id}`
                    );
                    throw new Error("That attachment is not yours to send.");
                }
                const content = await ctx.client.readBlob(attachment.blobId, attachment.containerId);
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
export async function sendNow(
    ctx: ServiceContext,
    envelope: PluginRpcEnvelope,
    payload: SendPayload
): Promise<Record<string, unknown>> {
    const { channel, server, posted } = await post(ctx, envelope, payload);
    // Straight back for the message that was just posted, so it appears where it was typed rather
    // than up to a poll interval later.
    await ctx.echo(server.id, channel);
    // And *which* container it became, for a caller that wants to point at it afterwards — the
    // calendar's guest list says "Invited at 09:12" and opens the message. Undefined is a fine answer:
    // the send happened either way, and the mirror may simply not have it yet.
    const found = posted.length > 0 ? await messageContainers(ctx, channel.id, posted.slice(0, 1)) : new Map();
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
    ctx: ServiceContext,
    draft: Container,
    request: SendRequest,
    already: string[],
    onPosted: (ids: string[]) => Promise<void>,
    upload?: UploadProgress
): Promise<string[]> {
    if (!draft.parentId) {
        throw new Error("That draft is in no room");
    }
    const channel = await ctx.client.getContainer(draft.parentId);
    const channelId = configText(channel, "channelId");
    if (channel.type !== "rocketchat-channel" || !channelId) {
        throw new Error("That draft's room has no upstream id");
    }
    const server = await ctx.serverOf(channel.id);
    const source = await ctx.connect(server);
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
                posted.push(await postUpload(ctx, source, channelId, request, index, attachment, upload));
                await onPosted([...posted]);
            }
        }
    } finally {
        await source.close();
    }
    return posted.filter((id) => id !== "");
}

/**
 * Posts the request's upload at `index` and answers the upstream message carrying it, `""` when
 * RocketChat named none. One an earlier attempt stored is found rather than posted again when a
 * message carries it, and confirmed without storing it twice when none does.
 */
async function postUpload(
    ctx: ServiceContext,
    source: RocketChatSource,
    channelId: string,
    request: SendRequest,
    index: number,
    attachment: NonNullable<SendRequest["attachments"]>[number],
    upload: UploadProgress | undefined
): Promise<string> {
    const options = { markdown: index === 0 ? request.markdown : undefined, threadId: request.threadId };
    const earlier = upload?.stored?.index === index ? upload.stored : undefined;
    if (earlier) {
        // Stored by an attempt that did not hear how the posting went. Posted, if a message
        // carries it; confirmed now if not — the bytes are already there.
        const carrying = await source.messageCarrying(channelId, earlier.fileId, earlier.at);
        if (carrying) {
            return carrying;
        }
    }
    let fileId = earlier?.fileId;
    if (!fileId) {
        const content = await ctx.client.readBlob(attachment.blobId, attachment.containerId);
        fileId = await source.store(channelId, {
            filename: attachment.filename,
            contentType: attachment.contentType,
            content
        });
        await upload?.onStored({ index, fileId, at: new Date().toISOString() });
    }
    const id = await source.confirm(channelId, fileId, options);
    return id ?? "";
}

/** Every unsent draft on the platform, for {@link courier}'s sweep. */
async function* everyDraft(ctx: ServiceContext): AsyncIterable<Container> {
    yield* ctx.client.iterateByType("rocketchat-draft");
}

/**
 * What the courier needs of this service: the platform's drafts, the posting ({@link postParts}), a
 * check upstream for a message a lost answer may have posted, and the hand-over once it is sent.
 */
function courierDeps(ctx: ServiceContext, key: string): CourierDeps {
    return {
        logger: ctx.logger,
        key,
        // Only "gone" ends a run quietly; any other failure lands in the courier's "could not deliver".
        getDraft: (draftId) => ctx.client.findContainer(draftId),
        async writeSending(draftId: string, sending: Sending) {
            // Over what the draft says *now*, and replacing `sending` whole, so a cleared error is cleared.
            const current = await ctx.client.getContainer(draftId);
            await ctx.client.updateContainer(draftId, { config: { ...configOf(current), sending } });
        },
        listDrafts: () => everyDraft(ctx),
        post: (draft, request, already, onPosted, upload) => postParts(ctx, draft, request, already, onPosted, upload),
        async exists(draft, messageId) {
            const server = await ctx.serverOf(draft.id);
            const source = await ctx.connect(server);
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
            const channel = await ctx.client.getContainer(draft.parentId);
            const server = await ctx.serverOf(channel.id);
            const payload: SendPayload = {
                markdown: request.markdown,
                threadId: request.threadId,
                draftId: draft.id,
                ...(request.written !== undefined ? { written: request.written } : {})
            };
            // Straight back for the message just posted, so it appears where it was typed rather than up
            // to a poll interval later.
            await ctx
                .echo(server.id, channel)
                .catch((error: unknown) => ctx.logger.warn("could not read a sent message back", error));
            const adopted = await handOver(ctx, channel, draft.id, posted, payload);
            if (!adopted) {
                // The read-back has not got there yet. Tried again in the background, and by the sweep
                // after that: the send has happened, and nobody is waiting on the tidying.
                void adoptLater(ctx, channel, draft.id, posted, payload);
            }
        }
    };
}

/** The courier that posts accepted drafts for this service, sweeps for unsent ones and hands each over. */
export function draftCourier(ctx: ServiceContext, key: string): DraftCourier {
    return new DraftCourier(courierDeps(ctx, key));
}

/**
 * **A person asked for this draft to be sent; from here it is this service's** (ADR 0025 §5).
 *
 * Checked against the request the platform authorised — the draft is in this room, every attachment is
 * one this person may post — then recorded on the draft and answered at once. The posting, the
 * retrying and the hand-over are {@link courier}'s, and none of them needs the window that asked.
 */
export async function acceptDraft(
    ctx: ServiceContext,
    courier: DraftCourier,
    envelope: PluginRpcEnvelope,
    payload: SendPayload & { draftId: string }
): Promise<Record<string, unknown>> {
    // Only "gone" means sent: an outage is not, and answering "sent already" for one let the draft go.
    const draft = await ctx.client.findContainer(payload.draftId);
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
        const holder = await ctx.client.getContainer(attachment.containerId);
        if (!(await mayPost(ctx, holder, envelope))) {
            ctx.logger.warn(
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

/**
 * The containers the mirror made for these upstream ids, looked for from the newest end of the room.
 *
 * Newest first because that is where something just sent is: walking from the oldest message of a
 * room with eight thousand in it, a fixed budget runs out long before it gets there.
 */
async function messageContainers(ctx: ServiceContext, roomId: string, ids: string[]): Promise<Map<string, Container>> {
    const wanted = new Set(ids);
    const found = new Map<string, Container>();
    let after: string | undefined;
    for (let page = 0; page < 4 && found.size < wanted.size; page += 1) {
        const listed = await ctx.client.listChildren(roomId, { dir: "desc", limit: 250, after });
        for (const child of listed.items) {
            const id = configText(child, "messageId");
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
function handOver(
    ctx: ServiceContext,
    channel: Container,
    draftId: string,
    posted: string[],
    payload: SendPayload
): Promise<HandedOver> {
    const before = handingOver.get(draftId) ?? Promise.resolve(undefined);
    const run = before
        .catch(() => undefined) // the earlier hand-over's failure is its own caller's; this one only waits
        .then(() => adopt(ctx, channel, draftId, posted, payload))
        .finally(() => {
            if (handingOver.get(draftId) === run) {
                handingOver.delete(draftId);
            }
        });
    handingOver.set(draftId, run);
    return run;
}

/** The message container the draft became, or undefined when the mirror does not have it yet. */
async function adopt(
    ctx: ServiceContext,
    channel: Container,
    draftId: string,
    posted: string[],
    payload: SendPayload
): Promise<HandedOver> {
    // Read again rather than trusted from whoever started this: an earlier hand-over may have finished.
    const draft = await ctx.client.getContainer(draftId).catch(() => undefined);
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
        await ctx.client.deleteContainer(draft.id).catch(() => undefined);
        return {};
    }
    const found = await messageContainers(ctx, channel.id, posted);
    const primary = found.get(posted[0]!);
    if (!primary) {
        return undefined;
    }
    // What is embedded in the draft goes first, while nothing has been taken away yet: a container
    // that cannot move stays in the draft, and so does the draft, rather than being deleted with it.
    const { moved, stranded } = await moveEmbeds(ctx, draft.id, primary.id);
    // The body before the config: the config change is what an open conversation hears, and it
    // should find the words already written when it reads them.
    await ctx.client.writeContent(primary.id, written, "replace");
    const rest = posted.slice(1);
    await ctx.client.updateContainer(primary.id, {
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
    await dropMirroredParts(ctx, primary.id, moved, found, posted[0]);
    // Which message it became, on the draft itself, before it goes — or instead, when it has to stay
    // to hold what could not move. Whatever brings this draft back afterwards — a restore, a stale
    // copy — every window then reads it as that message and never as one still on its way, which
    // would draw the message again as the newest in the room (`finished` in `src/lib/outgoing.ts`).
    await ctx.client
        .updateContainer(draft.id, {
            config: { ...configOf(draft), sending: { ...sending, messageIds: posted, adoptedAs: primary.id } }
        })
        .catch((error: unknown) => ctx.logger.warn("could not mark a draft as handed over", error));
    if (stranded > 0) {
        return { containerId: primary.id };
    }
    await ctx.client.deleteContainer(draft.id);
    return { containerId: primary.id };
}

/**
 * Moves every container embedded in a sent draft under the message it became, answering the ids that
 * moved and how many could not (each logged and left in the draft).
 */
async function moveEmbeds(
    ctx: ServiceContext,
    draftId: string,
    messageId: string
): Promise<{ moved: Set<string>; stranded: number }> {
    let stranded = 0;
    const moved = new Set<string>();
    for await (const child of ctx.client.iterateChildren(draftId)) {
        try {
            await ctx.client.moveContainer(child.id, { parentId: messageId });
            moved.add(child.id);
        } catch (error) {
            stranded += 1;
            ctx.logger.warn(`could not move ${child.type} ${child.id} from a sent draft into its message`, error);
        }
    }
    return { moved, stranded };
}

/**
 * Deletes what the mirror filed for a send that the adopted message now stands for: the file children
 * of `primaryId` that did not move there from the draft, then every found message but the first id's.
 */
async function dropMirroredParts(
    ctx: ServiceContext,
    primaryId: string,
    moved: ReadonlySet<string>,
    found: ReadonlyMap<string, Container>,
    firstId: string | undefined
): Promise<void> {
    for await (const child of ctx.client.iterateChildren(primaryId)) {
        if (child.type === "file" && !moved.has(child.id)) {
            await ctx.client.deleteContainer(child.id);
        }
    }
    for (const [id, message] of found) {
        if (id !== firstId) {
            await ctx.client.deleteContainer(message.id);
        }
    }
}

/**
 * {@link adopt}, retried for a while — a room busy with an import, or a mirror waiting on the rate
 * limiter, can take minutes to file a message. Not for ever: a window that finds the message in the
 * room with the draft still waiting finishes it (`finishHandOver`), which also covers a restart.
 */
async function adoptLater(
    ctx: ServiceContext,
    channel: Container,
    draftId: string,
    posted: string[],
    payload: SendPayload
): Promise<void> {
    for (const wait of [2_000, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000]) {
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
        try {
            if (await handOver(ctx, channel, draftId, posted, payload)) {
                return;
            }
        } catch (error) {
            ctx.logger.warn(`could not turn draft ${draftId} into the message it became`, error);
            return;
        }
    }
    ctx.logger.warn(`the message draft ${draftId} became never arrived; the draft stays`);
}
