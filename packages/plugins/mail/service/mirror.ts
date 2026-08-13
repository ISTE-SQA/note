import type { Container } from "@note/protocol";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { ImapMailProvider } from "./imap.js";
// Shared with the browser half deliberately: the mirror computes a preview when a mail arrives, and
// the list computes one for anything mirrored before previews existed. Two implementations would mean
// two answers for the same message depending on when it landed.
import { previewOf } from "../src/preview.js";
import { readSettings, type MailMessage, type MailProvider } from "./provider.js";

/**
 * Mirroring a mailbox into the tree (§7.6): account → folder → thread → message, all of them
 * containers created through the platform's API like anything else.
 *
 * **The containers are the state.** This service keeps nothing across a restart — no cursor file, no
 * database — because the platform already holds the answer to every question it needs: which folders
 * exist, which messages are already here, and how far each folder has been read (`config.lastUid`).
 * That is what makes the service disposable, which D9 asks for and which a poller that remembered
 * things would quietly stop being.
 *
 * **Nothing bulk-loads.** A folder seen for the first time yields its most recent `recent` messages
 * and no more; afterwards only what has arrived since. The risk register's line about melting the
 * upstream server is about exactly this loop.
 */

/** How a message's `config` is shaped. The message list reads these without opening any body. */
export interface MailMessageConfig {
    uid: number;
    messageId: string;
    from: string;
    fromName: string;
    to: string[];
    cc: string[];
    date: string;
    seen: boolean;
    hasAttachments: boolean;
    /**
     * The message's opening words (`preview.ts`), so a folder's list can say what a mail is about
     * without opening it. Stored rather than derived on read for the reason the rest of this config
     * exists: drawing a list must not cost one body fetch per row.
     */
    preview: string;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

/**
 * Which thread a message belongs to.
 *
 * The first entry of `References` is the root of the conversation and is what every mail client
 * threads on; `In-Reply-To` is the fallback for a client that sent only that; and a message with
 * neither starts a thread of its own, keyed by its own id. Subject matching is deliberately **not**
 * used — "Re: lunch" from two different conversations is two conversations, and merging them by their
 * first line is how a mail client loses somebody's reply.
 */
function threadKeyOf(message: MailMessage): string {
    return message.references[0] ?? message.inReplyTo ?? message.messageId;
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake mailbox with no server in sight. */
    connect?: (settings: ReturnType<typeof readSettings>) => MailProvider;
}

export class MailMirror {
    /**
     * The pass currently running for each account, so two never run at once.
     *
     * There are three things that start one — the poll timer, a reconnect, and somebody pressing
     * "Check now" — and nothing stops them coinciding. When they did, each pass saw the same message
     * with no attachment stored and each stored it: one mail with three identical attachments, which
     * is how this was found. Whoever arrives second waits for the first and returns; a mirror pass is
     * idempotent, so waiting gives them the same answer running would have.
     */
    private readonly running = new Map<string, Promise<void>>();

    constructor(private readonly deps: MirrorDeps) {}

    /** Every account this service can see. What runs on connect, and on the poll timer. */
    async syncAll(): Promise<void> {
        for await (const account of this.deps.client.iterateByType("mail-account")) {
            try {
                await this.syncAccount(account.id);
            } catch (error) {
                // One unreachable server must not stop the others. The account stays in the tree with
                // whatever it last mirrored, which is the honest state: this is a mirror, not a client.
                this.deps.logger.warn(`could not mirror ${account.title}`, error);
            }
        }
    }

    async syncAccount(accountId: string): Promise<void> {
        const running = this.running.get(accountId);
        if (running) {
            return running;
        }
        const pass = this.readAccount(accountId).finally(() => this.running.delete(accountId));
        this.running.set(accountId, pass);
        return pass;
    }

    private async readAccount(accountId: string): Promise<void> {
        const account = await this.deps.client.getContainer(accountId);
        const secrets = await this.deps.client.getSecrets(accountId);
        const settings = readSettings(configOf(account), secrets);
        if (!settings.host || !settings.username) {
            this.deps.logger.warn(`${account.title} is not configured yet; skipping`);
            return;
        }

        const provider = this.deps.connect?.(settings) ?? new ImapMailProvider(settings);
        try {
            const folders = await provider.listFolders();
            const existing = new Map<string, Container>();
            for await (const child of this.deps.client.iterateChildren(accountId)) {
                const path = textAt(child, "path");
                if (path) {
                    existing.set(path, child);
                }
            }

            for (const folder of folders) {
                if (folder.noSelect) {
                    continue;
                }
                let container = existing.get(folder.path);
                if (!container) {
                    container = await this.deps.client.createContainer({
                        type: "mail-folder",
                        parentId: accountId,
                        title: folder.name,
                        config: { path: folder.path }
                    });
                }
                await this.syncFolder(provider, container, settings.recent);
            }
        } finally {
            await provider.close();
        }
    }

    private async syncFolder(provider: MailProvider, folder: Container, recent: number): Promise<void> {
        const path = textAt(folder, "path");
        if (!path) {
            return;
        }
        const lastUid = numberAt(folder, "lastUid");
        const messages = await provider.fetchRecent(path, recent, lastUid);
        if (messages.length === 0) {
            return;
        }

        // The threads that already exist in this folder, by key. Loaded once per pass rather than
        // per message: a folder with fifty threads would otherwise be fifty listings.
        const threads = new Map<string, Container>();
        for await (const child of this.deps.client.iterateChildren(folder.id)) {
            const key = textAt(child, "threadKey");
            if (key) {
                threads.set(key, child);
            }
        }

        let highest = lastUid ?? 0;
        for (const message of messages) {
            try {
                const key = threadKeyOf(message);
                let thread = threads.get(key);
                if (!thread) {
                    thread = await this.deps.client.createContainer({
                        type: "mail-thread",
                        parentId: folder.id,
                        // The subject of the message that started it. A later "Re:" does not rename
                        // the thread, which is why this is only set at creation.
                        title: message.subject,
                        config: { threadKey: key }
                    });
                    threads.set(key, thread);
                }
                await this.storeMessage(thread, message);
                highest = Math.max(highest, message.uid);
            } catch (error) {
                // A message that cannot be stored — a body the platform refuses, an attachment over
                // the size cap — must not block the ones behind it, and must not advance the mark
                // past itself either, so the next pass tries again.
                this.deps.logger.warn(`could not store message ${message.uid} in ${path}`, error);
                break;
            }
        }

        if (highest > (lastUid ?? 0)) {
            await this.deps.client.updateContainer(folder.id, {
                config: { ...configOf(folder), lastUid: highest }
            });
        }
    }

    /**
     * One message: the container, its body, and its attachments.
     *
     * **Resumable, not skippable.** Existence is checked by `messageId` — a mirror runs again after
     * every restart, and a mail that appeared twice would appear twice for good — but finding the
     * container is not a reason to stop: an earlier pass may have created the message and then failed
     * on its third attachment. Returning early there is how a mail keeps a missing attachment
     * permanently, since the next pass sees the message and leaves. So each piece is checked for
     * itself, and anything already there is left alone.
     */
    private async storeMessage(thread: Container, message: MailMessage): Promise<void> {
        let existing: Container | undefined;
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            if (textAt(child, "messageId") === message.messageId) {
                existing = child;
                break;
            }
        }
        if (existing) {
            await this.storeAttachments(existing, message);
            return;
        }

        const config: MailMessageConfig = {
            uid: message.uid,
            messageId: message.messageId,
            from: message.from?.address ?? "",
            fromName: message.from?.name ?? "",
            to: message.to.map((address) => address.address),
            cc: message.cc.map((address) => address.address),
            date: message.date,
            seen: message.seen,
            hasAttachments: message.attachments.length > 0,
            preview: previewOf(message.markdown)
        };

        const container = await this.deps.client.createContainer({
            type: "mail-message",
            parentId: thread.id,
            title: message.subject,
            config: config as unknown as Record<string, unknown>
        });

        // The body goes through the platform, which writes it into the container's `document@1`
        // document as a full peer (ADR 0010). This is why a mirrored mail is searchable the moment it
        // lands and readable by the agent without this plugin running.
        await this.deps.client.writeContent(container.id, message.markdown, "replace");
        await this.storeAttachments(container, message);
    }

    /** The attachments of one message, as File containers (§7.6). Anything already stored is skipped. */
    private async storeAttachments(container: Container, message: MailMessage): Promise<void> {
        if (message.attachments.length === 0) {
            return;
        }
        const stored = new Set<string>();
        for await (const child of this.deps.client.iterateChildren(container.id)) {
            stored.add(child.title);
        }

        for (const attachment of message.attachments) {
            if (stored.has(attachment.filename)) {
                continue;
            }
            const file = await this.deps.client.createContainer({
                type: "file",
                parentId: container.id,
                title: attachment.filename
            });
            const blob = await this.deps.client.uploadBlob(file.id, attachment.content, {
                contentType: attachment.contentType,
                // Nobody chose this file (§3.4). It is marked unsafe until a person says otherwise,
                // which is the one thing the file plugin's viewer asks before rendering it.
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
}
