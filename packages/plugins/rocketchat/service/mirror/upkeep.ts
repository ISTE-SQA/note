import { configOf, type Container } from "@note/protocol";
import { quotedIds } from "../../src/lib/quote.js";
import { doing } from "../heap-watch.js";
import { attachFile } from "./attachments.js";
import {
    NO_TEXT,
    bodyOf,
    messageType,
    saysSomething,
    titleOf,
    withQuotedFile,
    type ChatMessageConfig
} from "./messages.js";
import { fileSafety, textAt, type AccountAccess, type MirrorIo } from "./platform.js";
import type { ServerQueues } from "./queue.js";
import { storedMessages } from "./writer.js";

/**
 * The once-per-room catching up after a pass: what every message carries recorded, forwards stored
 * before quotes were read read again, and the room's files brought in line with the server's trust —
 * each stamped on the room once done, so no later pass looks again.
 *
 * A module of its own because it repairs what earlier builds of the mirror stored, and none of it is
 * part of mirroring what is new.
 */

/**
 * Stamped on a room once every message in it says whether it has text (`ChatMirror.recordFacts`).
 * A number, so a later fact can ask for another pass.
 */
const FACTS_KEY = "messageFacts";
const FACTS_VERSION = 1;

/**
 * Stamped on a room once no message in it is still titled with a bare quote link — what a forward was
 * stored as before the mirror read the quote RocketChat attached to it (`ChatMirror.rereadQuotes`).
 */
const QUOTES_KEY = "quotesRead";
/** A title that starts with a quote link: the forward, or the quoting reply, stored before quotes were read. */
const BARE_QUOTE_TITLE = /^\[\s*\]\(\S*[?&]msg=/;
/**
 * How many such messages one turn asks the server about. Each is a `chat.getMessage`, and RocketChat
 * allows ten a minute by default, so a room with a hundred would otherwise hold the server's queue for
 * ten minutes. The rest are left for the next pass, and the room is stamped only once none are left.
 */
const QUOTES_PER_TURN = 5;

/**
 * Stamped on a room once every file mirrored into it is marked safe (`ChatMirror.trustFiles`), and
 * taken off again while the server does not trust its files, so that turning it back on catches up
 * what arrived in between.
 */
const TRUSTED_KEY = "filesTrusted";

/** The upkeep a pass ends with, in `later` turns of the server's queue. */
export class RoomUpkeep {
    constructor(
        private readonly io: MirrorIo,
        private readonly queues: ServerQueues,
        private readonly account: AccountAccess
    ) {}

    /**
     * The once-per-room catching up after a pass, each in a `later` turn of its own and only for a room
     * not yet stamped: what its messages carry, its forwarded messages read again, and its files'
     * trust brought in line with `trusted`. A failure is logged and leaves the room unstamped.
     */
    async run(serverId: string, containers: Container[], trusted: boolean): Promise<void> {
        for (const room of containers) {
            if (configOf(room)[FACTS_KEY] === FACTS_VERSION) {
                continue;
            }
            // A turn per room, behind everything else: nobody is waiting for this, and a message
            // arriving must not wait for a room's worth of it.
            await this.queues
                .serialize(serverId, () => this.recordFacts(room.id), "later")
                .catch((error: unknown) => {
                    // Unstamped, so the next pass tries this room again.
                    this.io.logger.warn(`could not record what the messages in ${room.title} carry`, error);
                });
        }
        for (const room of containers) {
            if (configOf(room)[QUOTES_KEY] === true) {
                continue;
            }
            await this.queues
                .serialize(serverId, () => this.rereadQuotes(serverId, room.id), "later")
                .catch((error: unknown) => {
                    this.io.logger.warn(`could not read the forwarded messages in ${room.title} again`, error);
                });
        }
        for (const room of containers) {
            if ((configOf(room)[TRUSTED_KEY] === true) === trusted) {
                continue;
            }
            await this.queues
                .serialize(serverId, () => this.trustFiles(room.id, trusted), "later")
                .catch((error: unknown) => {
                    this.io.logger.warn(`could not mark the files in ${room.title} safe`, error);
                });
        }
    }

    /**
     * Marks every file already mirrored into one room safe, once, for a server that trusts its files.
     *
     * Files stored before the setting existed, or while it was off, were stored `unsafe`, and the
     * setting is only worth having if it reaches them too. Walked like `recordFacts`, through the
     * messages that say they carry a file. Never the other way: switching trust off stops marking new
     * files and leaves alone what is already safe, because some of that a person marked by hand. So
     * turning it off only takes the stamp away.
     */
    private async trustFiles(roomId: string, trusted: boolean): Promise<void> {
        doing(`marking the files in ${roomId} ${trusted ? "safe" : "unsafe"}`);
        if (trusted) {
            for await (const message of this.io.client.iterateChildren(roomId)) {
                if (message.type !== messageType || configOf(message).hasFile !== true) {
                    continue;
                }
                for await (const file of this.io.client.iterateChildren(message.id)) {
                    const blobId = file.type === "file" ? textAt(file, "blobId") : undefined;
                    if (blobId) {
                        await this.io.client.setBlobSafety(blobId, file.id, "safe");
                    }
                }
            }
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.io.client.getContainer(roomId);
        const config: Record<string, unknown> = { ...configOf(room), [TRUSTED_KEY]: true };
        if (!trusted) {
            delete config[TRUSTED_KEY];
        }
        await this.io.client.updateContainer(roomId, { config });
    }

    /**
     * `hasText` for the messages of one room mirrored before the mirror wrote it — once per room.
     *
     * A row without it reads as "may have text", which is right for nearly all of them: the title is
     * the first line of the text, so only a message titled after its file or `(no text)` can be
     * saying nothing. Those few are read and marked, and the room is stamped so that no later pass
     * looks again. The stamp goes on the room and not the server because the service answers a change
     * to its server container with a whole pass. Every write here is idempotent.
     */
    private async recordFacts(roomId: string): Promise<void> {
        doing(`recording what the messages in ${roomId} carry`);
        for await (const message of this.io.client.iterateChildren(roomId)) {
            const config = configOf(message) as Partial<ChatMessageConfig>;
            if (message.type !== messageType || typeof config.hasText === "boolean") {
                continue;
            }
            if (config.hasFile !== true && message.title !== NO_TEXT) {
                continue;
            }
            const { text } = await this.io.client.getContainerText(message.id);
            await this.io.client.updateContainer(message.id, {
                config: { ...configOf(message), hasText: saysSomething(text) }
            });
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.io.client.getContainer(roomId);
        await this.io.client.updateContainer(roomId, {
            config: { ...configOf(room), [FACTS_KEY]: FACTS_VERSION }
        });
    }

    /**
     * The messages of one room that were stored as a bare quote link, read again and rewritten — a few
     * per turn, and the room stamped once there are none.
     *
     * A forward is a link to a message in another room and nothing else, and until the mirror read the
     * quote RocketChat attaches to it, that link was all it stored: an invisible anchor in an empty
     * bubble, titled with its own URL. Fixing the reader fixes new forwards only, so the old ones are
     * found by that title and written the way they would be today — body, title and file.
     */
    private async rereadQuotes(serverId: string, roomId: string): Promise<void> {
        doing(`reading the forwarded messages in ${roomId} again`);
        const broken: Container[] = [];
        for await (const message of this.io.client.iterateChildren(roomId)) {
            const config = configOf(message) as Partial<ChatMessageConfig>;
            if (message.type === messageType && BARE_QUOTE_TITLE.test(message.title) && config.written === undefined) {
                broken.push(message);
            }
        }
        if (broken.length > 0) {
            const { server, settings } = await this.account.accountOf(serverId);
            const source = this.account.connect(settings);
            try {
                for (const container of broken.slice(0, QUOTES_PER_TURN)) {
                    const messageId = textAt(container, "messageId");
                    const upstream = messageId ? await source.fetchMessage(messageId) : undefined;
                    if (!upstream) {
                        // Gone upstream: what is here is all there will ever be. Titled so that it is
                        // not asked about again.
                        await this.io.client.updateContainer(container.id, { title: NO_TEXT });
                        continue;
                    }
                    const stored = await storedMessages(this.io, roomId, { ids: quotedIds(upstream.markdown) });
                    const message = withQuotedFile(upstream, stored);
                    const body = bodyOf(message, stored);
                    await this.io.client.writeContent(container.id, body, "replace");
                    const held = configOf(container) as Partial<ChatMessageConfig>;
                    await this.io.client.updateContainer(container.id, {
                        title: titleOf(message),
                        config: {
                            ...configOf(container),
                            hasFile: held.hasFile === true || message.file !== undefined,
                            hasText: saysSomething(body)
                        }
                    });
                    if (message.file && held.hasFile !== true) {
                        await attachFile(this.io, source, container, message, fileSafety(server));
                    }
                }
            } finally {
                await source.close();
            }
            if (broken.length > QUOTES_PER_TURN) {
                return;
            }
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.io.client.getContainer(roomId);
        await this.io.client.updateContainer(roomId, { config: { ...configOf(room), [QUOTES_KEY]: true } });
    }
}
