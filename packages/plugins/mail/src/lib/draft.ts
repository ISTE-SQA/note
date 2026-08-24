import { draftFor, type ComposeMode } from "./compose.js";
import { readMessage, text, type MessageInfo } from "./config.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT } from "@note/editor-document";

/**
 * A reply that has not been sent is **a container** (§7.6).
 *
 * It used to be a string in view state: `ctx.view.ref("draft", "")`, which survived a pane being
 * split and nothing else. Close the tab and the reply was gone; open the mail on another machine and
 * it had never existed; and because a draft was not a container, it could hold no embed, appear in no
 * tree, and be written by nothing but the person typing. All four of those are the same missing
 * noun.
 *
 * So a draft is a `mail-draft`: a container with a `document@1` body like every other mail, filed
 * where the reply will go, marked in the tree as unsent, and picked up again by opening it. That is
 * also what makes it the **one thing the agent may do with mail** (§8, CLAUDE.md §4.5) — it creates
 * and edits containers, and there is no send tool anywhere for it to reach.
 *
 * **Answering a lone mail promotes it into a thread first.** A conversation is something that happens
 * to a mail, and it happens the moment somebody replies — the mirror does exactly this when a reply
 * arrives from the far end (`mirror.ts`), and a reply written here is the same event seen from the
 * other side. Without it a draft would have to hang off a message that is about to be moved.
 */

export interface DraftFields {
    mode: ComposeMode | "new";
    to: string[];
    cc: string[];
    subject: string;
    /** Threading headers, so the far end groups the reply under what it answers. */
    inReplyTo: string;
    references: string[];
    /** The message being answered, kept so a reopened draft still knows what it is about. */
    answering: string | null;
    /** File containers to send along — what a forward carries, beside anything rendered from an embed. */
    attachmentIds: string[];
}

function list(raw: Record<string, unknown>, key: string): string[] {
    const value = raw[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Tolerant of everything: a draft the agent created has a body and no headers at all. */
export function readDraft(container: Container): DraftFields {
    const raw = (container.config as Record<string, unknown> | null) ?? {};
    const mode = raw.mode;
    return {
        mode: mode === "reply" || mode === "replyAll" || mode === "forward" ? mode : "new",
        to: list(raw, "to"),
        cc: list(raw, "cc"),
        subject: typeof raw.subject === "string" ? raw.subject : container.title,
        inReplyTo: typeof raw.inReplyTo === "string" ? raw.inReplyTo : "",
        references: list(raw, "references"),
        answering: typeof raw.answering === "string" && raw.answering ? raw.answering : null,
        attachmentIds: list(raw, "attachmentIds")
    };
}

export function draftConfig(fields: DraftFields): Record<string, unknown> {
    return {
        mode: fields.mode,
        to: fields.to,
        cc: fields.cc,
        subject: fields.subject,
        inReplyTo: fields.inReplyTo,
        references: fields.references,
        answering: fields.answering,
        attachmentIds: fields.attachmentIds,
        /** What the tree and the folder listing read to draw the row as unsent. */
        draft: true
    };
}

/**
 * The first container at or above `from` of the given type.
 *
 * Walked rather than counted: a mail sits directly in its folder until somebody replies and inside a
 * thread afterwards, so a fixed number of steps up is wrong for one of the two shapes that are in
 * every mailbox at once.
 */
export async function ancestorOfType(
    ctx: ContainerContext,
    from: Container,
    type: string
): Promise<Container | undefined> {
    let current: Container | undefined = from;
    for (let step = 0; step < 6 && current; step += 1) {
        if (current.type === type) {
            return current;
        }
        current = current.parentId ? await ctx.containers.get(current.parentId).catch(() => undefined) : undefined;
    }
    return undefined;
}

/** This account's own address, so a reply-all does not copy the conversation back to itself. */
async function ownAddress(ctx: ContainerContext, from: Container): Promise<string> {
    const account = await ancestorOfType(ctx, from, "mail-account");
    return account ? text(account, "address") : "";
}

/**
 * A mail turning into a conversation: the thread it should have been in, with the mail moved inside.
 *
 * The same shape the mirror's own `promote` builds, and keyed the same way — `threadKey` is how a
 * reply arriving from the far end finds this conversation rather than starting a second one beside
 * it. The thread takes the mail's subject, because a later "Re:" does not rename a conversation.
 */
async function promote(ctx: ContainerContext, message: Container): Promise<Container> {
    const folderId = message.parentId;
    if (!folderId) {
        throw new Error("That message is not in a folder");
    }
    const info = readMessage(message);
    const thread = await ctx.containers.create({
        type: "mail-thread",
        parentId: folderId,
        title: message.title,
        config: { threadKey: text(message, "threadKey") || info.messageId }
    });
    await ctx.containers.move(message.id, { parentId: thread.id });
    return thread;
}

/**
 * The other direction: a conversation that was only ever one, and has just stopped being it.
 *
 * Answering a lone mail promotes it into a thread. Throwing that reply away should leave the mailbox
 * as it was found — a mail on its own in its folder — rather than a conversation of one message that
 * nobody ever had, sitting in the tree with a chevron and one thing under it.
 *
 * Deliberately narrow, because the shape it is looking for is exactly the shape `promote` leaves and
 * nothing else has it: **one message, nothing else**. Two messages is a conversation somebody really
 * had, and a second draft is a forward still being written. A thread the mirror built always has at
 * least two messages in it, so the only way to reach this state is through the promotion above.
 *
 * Returns where the reader should be looking afterwards: the mail, now back in its folder.
 */
export async function demote(ctx: ContainerContext, threadId: string): Promise<string | undefined> {
    const thread = await ctx.containers.get(threadId).catch(() => undefined);
    if (!thread || thread.type !== "mail-thread" || !thread.parentId) {
        return undefined;
    }
    const children = await ctx.containers.children(threadId, { limit: 50 });
    const [message] = children.items;
    if (children.items.length !== 1 || message?.type !== "mail-message") {
        return undefined;
    }
    await ctx.containers.move(message.id, { parentId: thread.parentId });
    // The thread is empty now, and an empty conversation is not a record of anything.
    await ctx.containers.remove(threadId);
    return message.id;
}

/** The conversation a reply to `message` belongs in — promoting the mail into one if it is on its own. */
export async function conversationFor(ctx: ContainerContext, message: Container): Promise<Container> {
    const parent = message.parentId ? await ctx.containers.get(message.parentId).catch(() => undefined) : undefined;
    if (parent?.type === "mail-thread") {
        return parent;
    }
    return promote(ctx, message);
}

export interface StartedDraft {
    draft: Container;
    /** The conversation it went into — worth opening, when answering a mail promoted a moment ago. */
    thread: Container;
}

/**
 * Starting a reply, a reply-all or a forward: the conversation, then the draft in it.
 *
 * The body is written straight into the draft's document, which is where a forward's quotation goes.
 * A reply starts empty on purpose — quoting the whole message above a two-word answer is a habit mail
 * clients have and nobody asked for; the conversation is on screen directly above the composer.
 */
export async function startDraft(
    ctx: ContainerContext,
    options: { message: Container; info: MessageInfo; subject: string; mode: ComposeMode; body?: string }
): Promise<StartedDraft> {
    const thread = await conversationFor(ctx, options.message);
    const prepared = draftFor(options.mode, options.info, {
        subject: options.subject,
        body: options.body ?? "",
        mine: await ownAddress(ctx, options.message)
    });

    const fields: DraftFields = {
        mode: options.mode,
        to: prepared.to,
        cc: prepared.cc,
        subject: prepared.subject,
        inReplyTo: prepared.inReplyTo ?? "",
        references: prepared.references,
        answering: options.message.id,
        attachmentIds: options.mode === "forward" ? await attachmentsOf(ctx, options.message.id) : []
    };

    const draft = await ctx.containers.create({
        type: "mail-draft",
        parentId: thread.id,
        title: prepared.subject || "Draft",
        config: draftConfig(fields)
    });
    if (prepared.body.trim()) {
        await writeBody(ctx, draft.id, prepared.body);
    }
    return { draft, thread };
}

/** The quoted original goes in as text; everything after that is typed into the live document. */
export async function writeBody(ctx: ContainerContext, draftId: string, markdown: string): Promise<void> {
    const handle = await ctx.document(draftId);
    await handle.ready;
    const content = handle.doc.getText(CONTENT);
    if (content.length === 0) {
        content.insert(0, markdown);
        handle.doc.commit();
    }
}

/**
 * The files a forward carries.
 *
 * The sender's attachments only: a picture fetched out of the body on this reader's say-so is a file
 * of this message too (`loadImages`), and forwarding it as an enclosure would send somebody a
 * newsletter with its own layout bolted on the end as sixteen loose images.
 */
async function attachmentsOf(ctx: ContainerContext, messageId: string): Promise<string[]> {
    try {
        const page = await ctx.containers.children(messageId, { limit: 50 });
        return page.items
            .filter((child) => child.type === "file" && !text(child, "remoteUrl"))
            .map((child) => child.id);
    } catch {
        return [];
    }
}
