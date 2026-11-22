import { configOf, type Container } from "@note/protocol";
import { messageType, type ChatMessageConfig, type WrittenMessage } from "./messages.js";
import type { MirrorIo } from "./platform.js";

/**
 * Messages written in Note, carried across an import that rewrites their room (ADR 0025): what was
 * written, and the containers embedded in it, parked in a holder while the room is discarded and put
 * back once each message is stored again.
 *
 * A module of its own because it is a small protocol with its own durable state — the holder and its
 * map — that an import which stopped half way leaves for the next one to finish.
 */

/**
 * Where a full import parks the containers embedded in messages written here while it rewrites the
 * room: a `rocketchat-draft`, because a room may hold only messages and drafts and a draft may hold
 * what a message holds — files and tables. The room itself refused a file (400: "A File cannot be put
 * inside a channel"), which failed the whole import of any room a picture had been sent into.
 *
 * Marked as already having become a message (`sending.adoptedAs`), which is what every reader of
 * drafts already passes over: the composer does not offer it, the conversation does not draw it as
 * on its way, and the courier does not send it. It carries the map of what belongs where (`aside`),
 * so an import that stopped before putting everything back is finished by the next one.
 */
const asideMark = "import-aside";

function asideOf(container: Container): Record<string, WrittenMessage> | undefined {
    const config = configOf(container);
    const sending = config.sending as { adoptedAs?: unknown } | undefined;
    if (container.type !== "rocketchat-draft" || sending?.adoptedAs !== asideMark) {
        return undefined;
    }
    const aside = config.aside;
    return aside && typeof aside === "object" ? (aside as Record<string, WrittenMessage>) : {};
}

/**
 * The messages of a room that were written in Note, read before an import discards the room, with
 * what is embedded in them moved up into the room so the discard does not take it.
 */
export async function setAsideWritten(
    io: MirrorIo,
    room: Container
): Promise<{ byId: Map<string, WrittenMessage>; absorbed: Set<string>; holder: Container | undefined }> {
    const byId = new Map<string, WrittenMessage>();
    const absorbed = new Set<string>();
    let holder: Container | undefined;
    const parked: { inner: string; messageId: string }[] = [];
    for await (const child of io.client.iterateChildren(room.id)) {
        const earlier = asideOf(child);
        if (earlier) {
            // An import that stopped before putting these back.
            holder ??= child;
            for (const [messageId, kept] of Object.entries(earlier)) {
                if (!byId.has(messageId)) {
                    byId.set(messageId, { ...kept, children: [...kept.children] });
                }
            }
            continue;
        }
        const config = configOf(child) as Partial<ChatMessageConfig>;
        if (child.type !== messageType || typeof config.written !== "string" || !config.messageId) {
            continue;
        }
        const kept: WrittenMessage = {
            text: config.written,
            ...(typeof config.sent === "string" ? { sent: config.sent } : {}),
            alsoMessageIds: config.alsoMessageIds ?? [],
            children: []
        };
        for await (const inner of io.client.iterateChildren(child.id)) {
            kept.children.push(inner.id);
            parked.push({ inner: inner.id, messageId: config.messageId });
        }
        byId.set(config.messageId, kept);
    }
    if (parked.length > 0) {
        holder = await parkWritten(io, room, holder, byId, parked);
    }
    for (const kept of byId.values()) {
        for (const also of kept.alsoMessageIds) {
            absorbed.add(also);
        }
    }
    return { byId, absorbed, holder };
}

/**
 * Moves the `parked` children of messages sent from Note into the room's holder — `holder`, or a
 * new one — after recording on it whose each one is (`byId`). Answers the holder.
 */
async function parkWritten(
    io: MirrorIo,
    room: Container,
    holder: Container | undefined,
    byId: Map<string, WrittenMessage>,
    parked: { inner: string; messageId: string }[]
): Promise<Container> {
    holder ??= await io.client.createContainer({
        type: "rocketchat-draft",
        parentId: room.id,
        title: "Set aside while importing",
        config: { threadId: "", draft: true, sending: { at: new Date().toISOString(), adoptedAs: asideMark } }
    });
    // The map first, so an import that stops halfway through the moves still knows whose
    // each one is.
    await io.client.updateContainer(holder.id, {
        config: { ...configOf(holder), aside: Object.fromEntries(byId) }
    });
    for (const { inner } of parked) {
        await io.client.moveContainer(inner, { parentId: holder.id });
    }
    return holder;
}

/**
 * The holder, once everything has gone back. Kept, with its map, while anything is still in it — a
 * message that could not be stored this time is put right by the next import rather than losing
 * the table that was in it.
 */
export async function releaseAside(io: MirrorIo, holder: Container | undefined, room: Container): Promise<void> {
    if (!holder) {
        return;
    }
    try {
        const left = await io.client.listChildren(holder.id, { limit: 1 });
        if (left.items.length > 0) {
            io.logger.warn(`some of what was written in ${room.title} could not be put back; kept aside`);
            return;
        }
        await io.client.deleteContainer(holder.id);
    } catch (error) {
        io.logger.warn("could not tidy what an import set aside", error);
    }
}

/** The other half of {@link setAsideWritten}: the embedded containers go back under their message. */
export async function putBackWritten(io: MirrorIo, message: Container, kept: WrittenMessage): Promise<void> {
    for (const id of kept.children) {
        await io.client.moveContainer(id, { parentId: message.id });
    }
}
