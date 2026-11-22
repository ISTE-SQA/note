import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import { noteMessage } from "../contacts.js";
// Shared with the browser half deliberately: the mirror computes a preview when a mail arrives, and
// the list computes one for anything mirrored before previews existed. Two implementations would mean
// two answers for the same message depending on when it landed.
import { previewOf } from "../../src/lib/preview.js";
// Shared with the browser half for the same reason: the row a conversation draws is stored on the
// conversation (ADR 0027), and the list has to read exactly what the mirror wrote.
import {
    FILED_VERSION,
    messageIdsIn,
    readSummary,
    summarise,
    threadDates,
    withMessage,
    withSummary
} from "../../src/lib/thread.js";
import type { MailMessage } from "../provider.js";
import { conversationsFor, type AccountIndex } from "./account-index.js";
import { textAt } from "./config.js";

/**
 * Filing mail into conversations, and taking it out again: the message container with its body, HTML
 * and attachments, the conversation it joins or opens, the folder's row for it, the conversation's
 * stored summary, and the trigger that tells the platform a mail arrived.
 *
 * A module of its own because it is the **only** writer that does this (ADR 0062): the poll, a history
 * import, the gap repair and a search click all file through it, and two writers that differed would
 * be two copies of one mail.
 */

/** How a message's `config` is shaped. The message list reads these without opening any body. */
interface MailMessageConfig {
    uid: number;
    /**
     * The folder path this mail was read from, upstream.
     *
     * A uid means nothing without it, and since a conversation is account-wide the container's own
     * parent no longer answers the question: a reply you sent lives inside the thread in `INBOX` and
     * its uid belongs to `Sent`. Marking it read against the folder it *sits* in would flag whichever
     * unlucky message happens to hold that uid there.
     */
    path: string;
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
    /**
     * Which conversation this message belongs to — the same key the thread container carries.
     *
     * Redundant with the thread above it, and kept because it is what a *reply* has to say: the
     * `References` header that threads a mail at the far end is built from it, and the folder list
     * matches a container that has gone against the rows it still has by the same key.
     */
    threadKey: string;
    /**
     * Set once somebody has asked for this message's remote images (`main.ts`, `loadImages`).
     *
     * The record of a decision, not a cache: the images themselves are file containers of the message
     * by then. It is here so that the answer outlives the reading — a client that asks again every
     * time you open a mail has not remembered anything.
     */
    imagesLoaded?: boolean;
    /**
     * The blob holding the sender's own HTML, when they sent any. Absent for a plain-text mail.
     *
     * A blob rather than a field because a mail's HTML is routinely tens of kilobytes of table layout
     * — `config` is read every time a container is listed, and a folder listing must not carry a
     * megabyte of markup nobody is looking at.
     */
    htmlBlobId?: string;
    /**
     * Which reading of a plain-text body this message's text was decoded by ({@link BODY_DECODED}).
     * Absent on mail mirrored before there was more than one; `mendBodies` fetches those again.
     */
    bodyDecoded?: number;
}

/**
 * Which reading of a plain-text body a message's text was decoded by, as `config.bodyDecoded`.
 *
 * - **1**: `format=flowed` unwrapped per quote depth (`flowed.ts`). Before it, `mailparser`'s decoder
 *   joined a wrapped quoted line with the next line whatever its depth, so a quoted paragraph read
 *   `> noch einmal > sortiert …` and a signature's `-- ` was glued onto the last quoted line.
 *
 * Raised when the decoding of a plain-text body changes, which is what sends every plain-text mail
 * stored under the older reading back to the server once (`mendBodies`, mirror/bodies.ts).
 */
export const BODY_DECODED = 1;

/**
 * The dates a link should carry: the ones of the mail it stands for.
 *
 * Both of them, so the row sits in the same place under "when it last changed" and "when it was
 * made" as the mail itself does. A message whose date could not be read leaves them unset rather
 * than dated now, which is what the platform would have done anyway.
 */
export function linkDates(target: Container): { sourceCreatedAt?: string; sourceUpdatedAt?: string } {
    // A message says when it was sent in its own config; a conversation carries the first and the
    // last of its mail on the platform's own columns.
    const created = textAt(target, "date") || target.sourceCreatedAt || "";
    const updated = target.sourceUpdatedAt || created;
    return created ? { sourceCreatedAt: created, sourceUpdatedAt: updated } : {};
}

/** Whether two addresses are the same person, which for mail means ignoring case and any spacing. */
function sameAddress(one: string | undefined, other: string | undefined): boolean {
    const clean = (address: string | undefined): string => (address ?? "").trim().toLowerCase();
    return clean(one) !== "" && clean(one) === clean(other);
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
export function threadKeyOf(message: MailMessage): string {
    // The *first id in* the first entry, not the entry: a provider that hands over a `References` it
    // could not split leaves the whole list in one string, and keying a conversation by that opens a
    // conversation nothing else will ever land in ({@link messageIdsIn}).
    return messageIdsIn(message.references[0])[0] ?? messageIdsIn(message.inReplyTo)[0] ?? message.messageId;
}

/**
 * Files mail into the account's conversations and takes it out again — the one writer of a
 * `mail-message`, its conversation and its folder rows, whichever part of the mirror is asking.
 */
export class MailFiler {
    constructor(private readonly deps: { client: PluginServiceClient; logger: Logger }) {}

    /**
     * `messages` filed in order until one will not store, which is logged and ends the run; answers the
     * highest uid filed, 0 when none was.
     */
    async storeUntilRefused(
        folder: Container,
        messages: MailMessage[],
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<number> {
        let highest = 0;
        for (const message of messages) {
            try {
                await this.storeMessage(folder, message, path, account, index);
                highest = Math.max(highest, message.uid);
            } catch (error) {
                // A message that cannot be stored — a body the platform refuses, an attachment over
                // the size cap — must not block the ones behind it, and must not advance the mark
                // past itself either, so the next pass tries again.
                this.deps.logger.warn(`could not store message ${message.uid} in ${path}`, error);
                break;
            }
        }
        return highest;
    }

    /**
     * One message, filed where the account says it belongs — and the **only** writer that does it.
     *
     * Extracted from the folder pass so that mirror-on-demand (ADR 0062) files a mail exactly as the
     * poll does. A search result and a poll producing subtly different containers for the same mail
     * is the kind of divergence nobody notices until a thread has two copies of one message in it.
     *
     * Answers with the container for the **message**, which is what a caller who clicked on it wants
     * to open — not the thread it may have been filed into.
     */
    async storeMessage(
        folder: Container,
        message: MailMessage,
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<Container> {
        const key = threadKeyOf(message);
        const conversations = conversationsFor(index, folder);
        const existing = conversations.get(key);
        /**
         * The conversation this mail belongs to — the one that already exists somewhere in the
         * account, or the one this mail starts (ADR 0027).
         *
         * A new conversation takes **this** message's subject, which is the only subject there is
         * when it is the only message. A history import walking backwards will therefore sometimes
         * open a conversation named "Re: lunch" and fill the mail it answers in underneath; the
         * alternative is renaming a thread from under somebody every time an older mail arrives.
         */
        const thread = existing ?? (await this.openConversation(folder, message.subject, key));
        if (!existing) {
            conversations.set(key, thread);
        }
        const filed = existing
            ? await this.storeIntoThread(thread, message, path, account)
            : { container: await this.createMessage(thread, message, path, account, key), created: true };
        // Wherever the conversation lives, this folder gets a row for the mail (FILED_VERSION).
        await this.fileHere(folder, thread, filed.container, index);
        if (filed.created) {
            // The row this conversation draws, brought forward by the message just filed into it. The
            // updated container goes back into the index because the next mail of the same
            // conversation may well be three lines further down the same pass.
            conversations.set(key, await this.summarised(thread, filed.container));
        }
        return filed.container;
    }

    /** Each of `messages` filed in order, one that will not store logged and skipped; answers how many were filed. */
    async storeEach(
        folder: Container,
        messages: MailMessage[],
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<number> {
        let stored = 0;
        for (const message of messages) {
            try {
                await this.storeMessage(folder, message, path, account, index);
                stored += 1;
            } catch (error) {
                this.deps.logger.warn(`could not store ${path}:${message.uid}`, error);
            }
        }
        return stored;
    }

    /**
     * Messages taken out of the tree, and the conversations they leave behind put right: counted again,
     * or removed when nothing is left in them.
     *
     * Only ever after the server has let go of them (see `moveMailUpstream`, mirror/moves.ts). A
     * conversation that still holds a draft is kept, because the draft is somebody's unfinished answer
     * and not the server's.
     */
    async removeMessages(messages: Container[]): Promise<void> {
        const threads = new Set<string>();
        for (const message of messages) {
            await this.deps.client.deleteContainer(message.id);
            if (message.parentId) {
                threads.add(message.parentId);
            }
        }
        for (const threadId of threads) {
            const thread = await this.deps.client.getContainer(threadId).catch(() => undefined);
            if (thread?.type !== "mail-thread" || thread.deletedAt) {
                continue;
            }
            const children: Container[] = [];
            for await (const child of this.deps.client.iterateChildren(threadId)) {
                children.push(child);
            }
            if (children.some((child) => child.type === "mail-message" || child.type === "mail-draft")) {
                const summary = summarise(children);
                await this.deps.client.updateContainer(threadId, {
                    config: withSummary(thread, summary),
                    ...threadDates(summary)
                });
            } else {
                await this.deps.client.deleteContainer(threadId);
            }
        }
    }

    /**
     * A message arriving in a conversation that already has a thread.
     *
     * **Resumable, not skippable.** Existence is checked by `messageId` — a mirror runs again after
     * every restart, and a mail that appeared twice would appear twice for good — but finding the
     * container is not a reason to stop: an earlier pass may have created the message and then failed
     * on its third attachment. Returning early there is how a mail keeps a missing attachment
     * permanently, since the next pass sees the message and leaves. So each piece is checked for
     * itself, and anything already there is left alone.
     */
    private async storeIntoThread(
        thread: Container,
        message: MailMessage,
        path: string,
        account: Container
    ): Promise<{ container: Container; created: boolean }> {
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            if (textAt(child, "messageId") === message.messageId) {
                await this.storeAttachments(child, message);
                // Not created, and the caller needs to know: counting this into the conversation's
                // row would add one to it on every re-read of a folder's window.
                return { container: child, created: false };
            }
        }
        return { container: await this.createMessage(thread, message, path, account), created: true };
    }

    /**
     * This folder's row for one mail the server put in it: a link to the message (ADR 0027).
     *
     * The link points at the **message**, not at the conversation holding it, because the folder is a
     * record of what the server put in it: a `Sent` folder whose rows were conversations would show
     * you the last thing the *other* person said under the heading "Sent". Opening one still lands in
     * the conversation — the reader walks up — so nothing is lost by pointing at the smaller thing.
     *
     * **Also when the conversation lives in this folder** ({@link FILED_VERSION}). It used to be
     * nothing then, on the grounds that the conversation's own row was already here — but that row
     * is one row for the whole exchange, so the second mail you sent in a thread you had started was
     * not in `Sent` at all, and the row that was drew the other person's latest answer.
     *
     * **And the conversation is written on the link**, in the link's own config. A row drawn from one
     * of these is opened as its conversation and *referenced* as its conversation (ADR 0027), and
     * without this the list would have to read the message's parent to find out which — one request
     * per link row, on every listing, which is the cost this whole shape exists to avoid.
     */
    private async fileHere(folder: Container, home: Container, target: Container, index: AccountIndex): Promise<void> {
        const linked = index.links.get(folder.id) ?? new Set<string>();
        if (linked.has(target.id)) {
            return;
        }
        await this.rowFor(folder, target, home.id);
        linked.add(target.id);
        index.links.set(folder.id, linked);
    }

    /** The link that gives `mail` its row in `folder`, naming `conversationId` and dated by the mail. */
    async rowFor(folder: Container, mail: Container, conversationId: string): Promise<Container> {
        // No title: a link's title is its target's (§2.3), and a copy taken now is a copy that goes
        // stale the first time the subject is corrected. The **dates** are copied, because those the
        // platform cannot take from a target: a row is ordered by its own `sourceUpdatedAt`, and a
        // link left without one is dated the moment the mirror wrote it — so a folder ordered newest
        // first put every link to a mail from 2019 at the top on the afternoon of the import
        // (ADR 0184).
        return await this.deps.client.createContainer({
            type: "link",
            parentId: folder.id,
            title: "",
            linkTo: mail.id,
            config: { conversation: conversationId },
            ...linkDates(mail)
        });
    }

    /**
     * A conversation, opened where its first mail landed.
     *
     * Which since ADR 0027 is not necessarily where the *next* one will arrive: you send a mail, the
     * server files the copy in `Sent`, and the answer lands in `INBOX`. The conversation belongs
     * where it started, and `INBOX` gets a link to the reply.
     */
    private async openConversation(folder: Container, title: string, key: string): Promise<Container> {
        return await this.deps.client.createContainer({
            type: "mail-thread",
            parentId: folder.id,
            title,
            // Filed from its first mail: everything that lands in it from now on is linked where it
            // arrived, so there is nothing of an older reading for `mendAccount` to mend in it.
            config: { threadKey: key, filed: FILED_VERSION }
        });
    }

    /**
     * The conversation's stored row, with one more message counted into it (ADR 0027).
     *
     * Counted forward rather than recomputed, because the message is in hand and listing the
     * conversation to discover what was just written into it is the cost this whole mechanism exists
     * to avoid. Answers with the thread as it now stands, so a caller holding it in an index is not
     * left with the copy from before.
     *
     * A failure is logged and swallowed: the summary is derived state, a reader that finds it stale
     * shows yesterday's sender on one row, and a mail that arrived is worth more than a tidy row.
     */
    private async summarised(thread: Container, message: Container): Promise<Container> {
        try {
            const summary = withMessage(readSummary(thread), message);
            return await this.deps.client.updateContainer(thread.id, {
                config: withSummary(thread, summary),
                ...threadDates(summary)
            });
        } catch (error) {
            this.deps.logger.warn(`could not summarise ${thread.title}`, error);
            return thread;
        }
    }

    /**
     * Conversations whose rows have changed in a way that cannot be counted forward.
     *
     * A flag read back from the server is the case: a mail becoming read does not mean the
     * conversation has nothing unread left in it, and one becoming unread again has to make the row
     * bold. Both need the whole conversation counted, so this lists it — once per conversation that
     * actually moved, which with `CONDSTORE` is a handful per pass and on a quiet mailbox is none.
     */
    async resummarise(threadIds: Iterable<string>): Promise<void> {
        for (const threadId of threadIds) {
            try {
                const thread = await this.deps.client.getContainer(threadId);
                if (thread.type !== "mail-thread") {
                    continue;
                }
                const children: Container[] = [];
                for await (const child of this.deps.client.iterateChildren(threadId)) {
                    children.push(child);
                }
                const summary = summarise(children);
                // The dates as well as the count: a conversation is *ordered* by these (ADR 0184),
                // and a recount that left them behind is a row that has moved in the list without
                // moving in the folder.
                await this.deps.client.updateContainer(threadId, {
                    config: withSummary(thread, summary),
                    ...threadDates(summary)
                });
            } catch (error) {
                this.deps.logger.warn(`could not count the conversation ${threadId}`, error);
            }
        }
    }

    /** One message: the container, its body, its HTML and its attachments. */
    private async createMessage(
        parent: Container,
        message: MailMessage,
        path: string,
        account: Container,
        threadKey?: string
    ): Promise<Container> {
        const config: MailMessageConfig = {
            uid: message.uid,
            path,
            messageId: message.messageId,
            from: message.from?.address ?? "",
            fromName: message.from?.name ?? "",
            to: message.to.map((address) => address.address),
            cc: message.cc.map((address) => address.address),
            date: message.date,
            seen: message.seen,
            hasAttachments: message.attachments.length > 0,
            preview: previewOf(message.markdown),
            threadKey: threadKey ?? threadKeyOf(message),
            bodyDecoded: BODY_DECODED
        };

        const container = await this.deps.client.createContainer({
            type: "mail-message",
            parentId: parent.id,
            title: message.subject,
            config: config as unknown as Record<string, unknown>,
            // When it was sent, on the platform's own column (ADR 0184). There is no second date: a
            // mail is not edited after it leaves, so `shownUpdatedAt` falls through to this one and a
            // mailbox imported this afternoon is dated by its mail rather than by the import.
            ...(message.date ? { sourceCreatedAt: message.date } : {})
        });

        // The body goes through the platform, which writes it into the container's `document@1`
        // document as a full peer (ADR 0010). This is why a mirrored mail is searchable the moment it
        // lands and readable by the agent without this plugin running.
        await this.deps.client.writeContent(container.id, message.markdown, "replace");
        await this.storeHtml(container, message);
        await this.storeAttachments(container, message);
        await this.announce(container, message, path, account);
        // Whoever it was from or to is somebody the composer can offer now, not after the next walk.
        noteMessage(account.id, container);
        return container;
    }

    /**
     * Tells the platform a mail arrived, so that workflows watching for one run (§8.2, ADR 0037).
     *
     * **After the body is written**, deliberately: the first thing a graph does with a mail is read
     * it, and a trigger fired before `writeContent` would hand a workflow a container whose text is
     * still empty. The attachments are stored first for the same reason.
     *
     * Addressed to the **account's owner**, which is who a mirrored mailbox belongs to. Deduplicated
     * on the account and the message id, because a mirror re-reads its window after every reconnect
     * and re-reports mails it has already seen — without a key, a reconnection loop would run every
     * matching workflow again over the same mail.
     *
     * A failure here is logged and swallowed. Mirroring the mail is the job; starting somebody's
     * workflow is a consequence of it, and a platform that is briefly unreachable must not leave the
     * mailbox unmirrored.
     */
    private async announce(
        container: Container,
        message: MailMessage,
        path: string,
        account: Container
    ): Promise<void> {
        // **Not for a mail this account sent.** "A mail arrived" is the event, and the copy of your
        // own message that the server files in `Sent` is not one — nor is the copy that comes back to
        // your Inbox when you write to yourself, or address a list you are on. Sent from Outlook and
        // mirrored here a minute later, it read as news and was announced as news.
        if (sameAddress(message.from?.address, textAt(account, "address"))) {
            return;
        }
        try {
            await this.deps.client.fireTrigger({
                triggerId: "mail.received",
                userId: account.ownerId,
                containerId: container.id,
                payload: {
                    from: message.from?.address ?? "",
                    fromName: message.from?.name ?? "",
                    to: message.to.map((address) => address.address).join(", "),
                    subject: message.subject,
                    text: message.markdown,
                    receivedAt: message.date,
                    folder: path,
                    hasAttachments: message.attachments.length > 0
                },
                dedupeKey: `${account.id}:${message.messageId}`
            });
        } catch (error) {
            this.deps.logger.warn(`could not report a new mail to the platform`, error);
        }
    }

    /**
     * The sender's own HTML, kept beside the markdown so the reader can draw the mail as it was sent.
     *
     * Marked **unsafe**, like an attachment and for the same reason (§3.4): nobody here chose to
     * receive it, and it is a document written by a stranger. What that flag buys is at the other end
     * — the reader will not load anything remote out of it until a person says to.
     *
     * A failure is logged and swallowed rather than raised. The markdown is already stored by this
     * point, so a mail whose HTML could not be kept is a mail that reads as text — worse, but not
     * worth failing the pass for and re-fetching the whole message next time.
     */
    private async storeHtml(container: Container, message: MailMessage): Promise<void> {
        if (!message.html) {
            return;
        }
        try {
            const blob = await this.deps.client.uploadBlob(container.id, new TextEncoder().encode(message.html), {
                contentType: "text/html; charset=utf-8",
                safety: "unsafe"
            });
            await this.deps.client.updateContainer(container.id, {
                config: { ...configOf(container), htmlBlobId: blob.id }
            });
        } catch (error) {
            this.deps.logger.warn(`could not store the HTML of message ${message.uid}`, error);
        }
    }

    /** The attachments of one message, as File containers (§7.6). Anything already stored is skipped. */
    async storeAttachments(container: Container, message: MailMessage): Promise<void> {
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
                title: attachment.filename,
                // An attachment is as old as the mail it came in. Without this, a search for files
                // from March finds none of the ones that arrived in March.
                ...(message.date ? { sourceCreatedAt: message.date } : {})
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
                    size: attachment.content.byteLength,
                    // What the body's `cid:` references point at. Only inline parts have one.
                    ...(attachment.cid ? { cid: attachment.cid } : {})
                }
            });
        }
    }
}
