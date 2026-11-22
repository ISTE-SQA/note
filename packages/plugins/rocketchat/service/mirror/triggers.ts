import { findEmbeds } from "@note/editor-model";
import type { Container } from "@note/protocol";
import { emojiFor } from "../../src/lib/emoji.js";
import { fromRocketChat } from "../../src/lib/outbound.js";
import { pictureLabel } from "../../src/lib/pictures.js";
import { readableText } from "../../src/lib/preview.js";
import { wordsOf, type ChatMessage, type ChatRoom } from "../source.js";
import type { newReactions } from "./messages.js";
import { textAt, type MirrorIo } from "./platform.js";

/**
 * Telling the platform what happened in a mirrored room, so that workflows watching it run (§8.2,
 * ADR 0037): a message arrived, somebody reacted to one.
 *
 * A module of its own because it is the mirror's only outward effect besides the containers it writes,
 * and what it reports is read back from what the mirror holds rather than from RocketChat.
 */

/** {@link announceReaction} for each reaction that arrived, except this account's own. */
export async function announceReactions(
    io: MirrorIo,
    arrived: ReturnType<typeof newReactions>,
    self: string | undefined,
    container: Container,
    message: ChatMessage,
    channel: ChatRoom,
    server: Container
): Promise<void> {
    for (const reaction of arrived) {
        // Your own reaction is no more news than your own message.
        if (self && reaction.username === self) {
            continue;
        }
        await announceReaction(io, container, message, reaction, channel, server);
    }
}

/**
 * Tells the platform somebody reacted, so that workflows watching for one run (§8.2, ADR 0037).
 *
 * One event per **person per emoji**, because that is what a person did: three people putting 📌
 * on the same message is three things happening, and a workflow that files it wants to know which
 * of them asked. The `dedupeKey` carries the same triple, so a mirror re-reading its window — which
 * it does on every reconnect — reports each of them exactly once.
 */
async function announceReaction(
    io: MirrorIo,
    container: Container,
    message: ChatMessage,
    reaction: { emoji: string; username: string },
    channel: ChatRoom,
    server: Container
): Promise<void> {
    try {
        await io.client.fireTrigger({
            triggerId: "rocketchat.reaction",
            userId: server.ownerId,
            containerId: container.id,
            payload: {
                channel: channel.name,
                emoji: reaction.emoji,
                // The character, for a notification to show. `emoji` stays the shortcode, because
                // that is what a trigger's filter has always been told to match ("such as
                // :pushpin:"). A server's own uploaded emoji has no character, and is its name.
                char: emojiFor(reaction.emoji)?.char ?? reaction.emoji.replace(/^:|:$/g, ""),
                from: reaction.username,
                ...(await readOut(io, container, message)),
                author: message.username ?? "",
                authorName: message.authorName ?? "",
                direct: channel.kind === "d",
                reactedAt: message.updatedAt || new Date().toISOString()
            },
            dedupeKey: `${server.id}:${message.id}:${reaction.emoji}:${reaction.username}`
        });
    } catch (error) {
        io.logger.warn("could not report a reaction to the platform", error);
    }
}

/**
 * Tells the platform a message arrived, so that workflows watching a room run (§8.2, ADR 0037).
 *
 * **After the message is fully stored** — body and attachment both — because the first thing a
 * graph does with a message is read it, and a trigger fired earlier would hand a workflow a
 * container that is still empty.
 *
 * Addressed to the **server container's owner**, which is whose account this mirror is. The key
 * is the upstream message id, because a mirror re-reads its window on every reconnect and would
 * otherwise run the same workflows again over messages it has already reported.
 */
export async function announce(
    io: MirrorIo,
    container: Container,
    message: ChatMessage,
    channel: ChatRoom,
    server: Container
): Promise<void> {
    try {
        await io.client.fireTrigger({
            triggerId: "rocketchat.message",
            userId: server.ownerId,
            containerId: container.id,
            payload: {
                channel: channel.name,
                from: message.username ?? "",
                // Both names, because they are different strings and a graph cannot derive
                // either from the other — see the manifest's `fromName`.
                fromName: message.authorName ?? "",
                ...(await readOut(io, container, message)),
                direct: channel.kind === "d",
                sentAt: message.at
            },
            dedupeKey: `${server.id}:${message.id}`
        });
    } catch (error) {
        io.logger.warn("could not report a new message to the platform", error);
    }
}

/**
 * What a message says, twice over, for a trigger: `text` to be read — a notification shows it as it
 * is — and `markdown` to be written somewhere that renders it.
 *
 * Both from what this mirror holds rather than from RocketChat's `msg`: a message sent from Note
 * carries what was written (`written`, embeds and all), where RocketChat holds a translation with
 * every embed turned into a picture. `text` names the embeds by their titles (`readableText`), and
 * a message that is only a file says which.
 */
async function readOut(
    io: MirrorIo,
    container: Container,
    message: ChatMessage
): Promise<{ text: string; markdown: string }> {
    const markdown = textAt(container, "written") ?? fromRocketChat(wordsOf(message));
    const titles = new Map<string, string>();
    // A handful at most, and one that cannot be read is simply not named.
    for (const embed of findEmbeds(markdown).slice(0, 8)) {
        const id = embed.ref.containerId;
        if (!titles.has(id)) {
            // Gone, not this owner's to read, or unreachable: the embed goes unnamed, the trigger still fires.
            const found = await io.client.getContainer(id).catch(() => undefined);
            titles.set(id, found && !found.deletedAt ? found.title : "");
        }
    }
    const read = readableText(markdown, (id) => titles.get(id));
    const picture = message.pictures?.[0];
    const text = read || (message.file ? `sent ${message.file.name}` : picture ? `sent ${pictureLabel(picture)}` : "");
    return { text, markdown };
}
