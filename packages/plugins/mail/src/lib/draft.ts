import { draftFor, quote, type ComposeMode } from "./compose.js";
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
 * **A reply goes into the conversation the mail is already in** (ADR 0027). Every mirrored message is
 * inside one, so there is nothing to create and nothing to move: the draft is a child of the mail's
 * own parent.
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
 * Whether this draft was **just started**, and so should have the caret in it.
 *
 * Both ways into a composer ask this, and neither has anything better to go on. Pressing Reply on a
 * mail that was sitting on its own in a folder *moves* it: the mail becomes a conversation, and the
 * reader is taken from the message they were looking at to the thread it is now in
 * (`MailActions.vue`). Pressing New message makes a draft in the drafts folder and shows it in the
 * reading pane, which is a second view being mounted over a container the first one created. Neither
 * journey has a piece of view state that survives it, and a module-level flag would be a second
 * answer to a question the container already answers. Its age is the signal: a draft made seconds ago
 * is the one the person is about to type in, whichever route they arrived by.
 *
 * The window is generous because the gap it spans is a container move, a navigation and a mount over
 * a websocket, and short because a draft opened tomorrow must not steal the keyboard.
 */
export function justStarted(draft: Container): boolean {
    return Date.now() - Date.parse(draft.createdAt) < 20_000;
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

/**
 * This account's own address, so a reply-all does not copy the conversation back to itself — and so a
 * folder of our own mail can strike us out of a row and name the other party (`otherThan`).
 *
 * Empty when the walk finds no account above `from`, which a caller must read as "not known" rather
 * than as "we have no address": striking out the empty string would strike out nothing, which is the
 * safe way round for both callers.
 */
export async function ownAddress(ctx: ContainerContext, from: Container): Promise<string> {
    const account = await ancestorOfType(ctx, from, "mail-account");
    return account ? text(account, "address") : "";
}

/**
 * The conversation a reply to `message` belongs in, which is the container holding it (ADR 0027).
 *
 * A read, not a creation: a message's parent **is** its conversation, enforced by the registry
 * (`creatableIn: ["mail-thread"]`). Anything else is a mail this plugin did not file, and refusing is
 * better than quietly building a second home for it beside the first.
 */
export async function conversationFor(ctx: ContainerContext, message: Container): Promise<Container> {
    const parent = message.parentId ? await ctx.containers.get(message.parentId).catch(() => undefined) : undefined;
    if (parent?.type !== "mail-thread") {
        throw new Error("That mail is not in a conversation");
    }
    return parent;
}

export interface StartedDraft {
    draft: Container;
    /** The conversation it went into, which is the one the mail it answers was already in. */
    thread: Container;
}

/**
 * Starting a reply, a reply-all or a forward: the conversation, then the draft in it.
 *
 * The body is written straight into the draft's document, which is where a forward's quotation goes.
 * A reply starts empty: the conversation is on screen directly above the composer, so the quote is
 * added when it is sent rather than written into the box ({@link quotedTrail}).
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

/**
 * What a reply carries under the words somebody typed: the message it answers, quoted in full, with
 * its own trail inside it — which is the whole conversation, and what every other mail client sends.
 *
 * It used to send nothing. A reply started empty because the thread is drawn right above the
 * composer, and that reasoning held for the person writing and for nobody else: the recipient got
 * "Yes, Thursday works" with no record of the question, anyone added on Cc got a conversation that
 * began in the middle, and the Outlook user at the other end — who expects the history under every
 * answer and replies above it — got a thread that lost its past one reply at a time.
 *
 * **Added at the send, not written into the draft.** The composer stays the two lines being written,
 * with the conversation above it where it already is; "nothing in this one yet" and "throw this away?"
 * keep reading what was typed; and a draft the agent writes cannot drop or mangle the quote, because
 * the quote is not in what it edits. The cost is that it cannot be trimmed by hand, which is the trade
 * Gmail makes too.
 *
 * Empty for a forward (its quote is already in the body, because there it *is* the content), for a
 * new message, and for an answered mail that has gone: a reply is never refused for want of a quote.
 */
export async function quotedTrail(ctx: ContainerContext, fields: DraftFields): Promise<string> {
    if ((fields.mode !== "reply" && fields.mode !== "replyAll") || !fields.answering) {
        return "";
    }
    const message = await ctx.containers.get(fields.answering).catch(() => undefined);
    if (!message) {
        return "";
    }
    let body = "";
    try {
        const handle = await ctx.document(message.id);
        await handle.ready;
        body = handle.doc.getText(CONTENT).toString();
    } catch {
        // The headers alone still say what this answers, which is most of what a quote is for.
    }
    return quote(readMessage(message), message.title || fields.subject, body);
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
