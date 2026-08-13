import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { RocketChatSource } from "./rocketchat.js";
import { readSettings, type ChatMessage, type ChatSource } from "./source.js";

/**
 * Mirroring a RocketChat server into the tree (§7.7): server → channel → message.
 *
 * Deliberately the same shape as the mail mirror, down to the locking, because they are the same job:
 * read somebody else's system, make containers out of it, never fetch everything, and be safe to run
 * again at any moment. Where the two differ is only what the upstream calls things.
 *
 * **The containers are the state.** No cursor file, no local database — how far a channel has been
 * read is `config.lastAt` on the channel container. A restarted service reconciles from the tree.
 */

export interface ChatMessageConfig {
    messageId: string;
    at: string;
    authorId: string;
    authorName: string;
    hasFile: boolean;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

/**
 * The title of a message container.
 *
 * A chat message has no subject, so it is titled with its own first line, clipped. That is what makes
 * it findable in search results and legible in the tree — the alternative is a thousand rows called
 * "Message", which is a thousand rows nobody can tell apart.
 */
function titleOf(message: ChatMessage): string {
    const firstLine = message.markdown.split("\n").find((line) => line.trim().length > 0) ?? "";
    const clipped = firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
    return clipped || (message.file ? message.file.name : "(no text)");
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake server. */
    connect?: (settings: ReturnType<typeof readSettings>) => ChatSource;
}

export class ChatMirror {
    /** One pass per server at a time; see the mail mirror, where the overlapping-pass bug was found. */
    private readonly running = new Map<string, Promise<void>>();

    constructor(private readonly deps: MirrorDeps) {}

    async syncAll(): Promise<void> {
        for await (const server of this.deps.client.iterateByType("rocketchat-server")) {
            try {
                await this.syncServer(server.id);
            } catch (error) {
                this.deps.logger.warn(`could not mirror ${server.title}`, error);
            }
        }
    }

    async syncServer(serverId: string): Promise<void> {
        const running = this.running.get(serverId);
        if (running) {
            return running;
        }
        const pass = this.readServer(serverId).finally(() => this.running.delete(serverId));
        this.running.set(serverId, pass);
        return pass;
    }

    private async readServer(serverId: string): Promise<void> {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        const settings = readSettings(configOf(server), secrets);
        if (!settings.url || !settings.username) {
            this.deps.logger.warn(`${server.title} is not configured yet; skipping`);
            return;
        }

        const source = this.deps.connect?.(settings) ?? new RocketChatSource(settings);
        try {
            const channels = await source.listChannels();
            const existing = new Map<string, Container>();
            for await (const child of this.deps.client.iterateChildren(serverId)) {
                const id = textAt(child, "channelId");
                if (id) {
                    existing.set(id, child);
                }
            }

            for (const channel of channels) {
                let container = existing.get(channel.id);
                if (!container) {
                    container = await this.deps.client.createContainer({
                        type: "rocketchat-channel",
                        parentId: serverId,
                        title: channel.name,
                        // `#` for a public channel, a lock for a private one, a person for a direct
                        // message: the tree says what kind of room this is without a legend.
                        icon: channel.kind === "c" ? "hash" : channel.kind === "p" ? "lock" : "user",
                        config: { channelId: channel.id, kind: channel.kind }
                    });
                }
                await this.syncChannel(source, container, settings.recent);
            }
        } finally {
            await source.close();
        }
    }

    private async syncChannel(source: ChatSource, channel: Container, recent: number): Promise<void> {
        const channelId = textAt(channel, "channelId");
        if (!channelId) {
            return;
        }
        const lastAt = textAt(channel, "lastAt");
        const messages = await source.fetchRecent(channelId, recent, lastAt);
        if (messages.length === 0) {
            return;
        }

        const stored = new Set<string>();
        for await (const child of this.deps.client.iterateChildren(channel.id)) {
            const id = textAt(child, "messageId");
            if (id) {
                stored.add(id);
            }
        }

        let newest = lastAt ?? "";
        for (const message of messages) {
            // Join and leave notices are the server talking about itself. They are not what anybody
            // came to read, and mirroring them fills a channel's history with "user joined".
            if (message.system) {
                newest = message.at > newest ? message.at : newest;
                continue;
            }
            try {
                if (!stored.has(message.id)) {
                    await this.storeMessage(source, channel, message);
                }
                newest = message.at > newest ? message.at : newest;
            } catch (error) {
                // Stop at the first failure rather than skipping past it: the mark must not advance
                // over a message that is not here, or it never will be.
                this.deps.logger.warn(`could not store message ${message.id}`, error);
                break;
            }
        }

        if (newest && newest !== lastAt) {
            await this.deps.client.updateContainer(channel.id, {
                config: { ...configOf(channel), lastAt: newest }
            });
        }
    }

    private async storeMessage(source: ChatSource, channel: Container, message: ChatMessage): Promise<void> {
        const config: ChatMessageConfig = {
            messageId: message.id,
            at: message.at,
            authorId: message.authorId,
            authorName: message.authorName,
            hasFile: message.file !== undefined
        };
        const container = await this.deps.client.createContainer({
            type: "rocketchat-message",
            parentId: channel.id,
            title: titleOf(message),
            config: config as unknown as Record<string, unknown>
        });
        await this.deps.client.writeContent(container.id, message.markdown, "replace");

        if (!message.file) {
            return;
        }
        // §7.7's *especially*: RocketChat's retention deletes uploads, so the copy that matters is
        // this one. A file the server has already dropped simply does not arrive, and the message
        // stays — which is the honest record of what happened.
        const attachment = await source.fetchFile(message.file);
        if (!attachment) {
            this.deps.logger.warn(`${message.file.name} is no longer on the server`);
            return;
        }
        const file = await this.deps.client.createContainer({
            type: "file",
            parentId: container.id,
            title: attachment.filename
        });
        const blob = await this.deps.client.uploadBlob(file.id, attachment.content, {
            contentType: attachment.contentType,
            safety: "unsafe"
        });
        await this.deps.client.updateContainer(file.id, {
            config: {
                blobId: blob.id,
                filename: attachment.filename,
                contentType: attachment.contentType,
                size: attachment.content.byteLength
            }
        });
    }
}
