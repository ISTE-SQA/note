import { draftFor, type ComposeMode } from "./compose.js";
import { isInlinePicture, text, type MessageInfo } from "./config.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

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
    /**
     * Whether the message being answered is quoted under this one **when it is sent** (`trail.ts`).
     *
     * Always for a reply. For a forward only when the draft says so: a forward started before the
     * quote moved to the send has it written into its body already, and quoting it a second time
     * would send the original twice.
     */
    quoteOnSend: boolean;
    /**
     * When Send was pressed on a machine with no server and the desktop app took the mail into its
     * outbox (ADR 0042). The draft is kept until the mail has gone — the service deletes it then — so
     * a queued send that is refused later still has the mail it was refused for. `null` otherwise.
     */
    queuedAt: string | null;
    /**
     * Where the service is with sending it, once a person pressed Send and the service took the mail
     * over (`service/courier.ts`). Written by the service only; {@link draftConfig} never writes it.
     */
    sending: DraftSending | null;
}

export interface DraftSending {
    state: "sending" | "failed" | "sent";
    /** When the service accepted the request this is about. */
    at?: string;
    error?: string;
    /** When the service tries again, for a failure it expects to pass. */
    retryAt?: string;
    /** The connection broke once the mail was on its way, so it may have arrived. */
    maybeSent?: boolean;
}

function readSending(raw: unknown): DraftSending | null {
    if (!raw || typeof raw !== "object") {
        return null;
    }
    const value = raw as Record<string, unknown>;
    const state = value.state;
    if (state !== "sending" && state !== "failed" && state !== "sent") {
        return null;
    }
    return {
        state,
        ...(typeof value.at === "string" ? { at: value.at } : {}),
        ...(typeof value.error === "string" ? { error: value.error } : {}),
        ...(typeof value.retryAt === "string" ? { retryAt: value.retryAt } : {}),
        ...(value.maybeSent === true ? { maybeSent: true } : {})
    };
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
        attachmentIds: list(raw, "attachmentIds"),
        quoteOnSend: mode === "reply" || mode === "replyAll" || (mode === "forward" && raw.quoteOnSend === true),
        queuedAt: typeof raw.queuedAt === "string" && raw.queuedAt ? raw.queuedAt : null,
        sending: readSending(raw.sending)
    };
}

/** What a draft's fields are written into its config as. */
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
        quoteOnSend: fields.quoteOnSend,
        ...(fields.queuedAt ? { queuedAt: fields.queuedAt } : {}),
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
 * All three start empty. The message they are about is on screen directly above the composer, so its
 * quote is added when the mail is sent rather than written into the box (`trail.ts`) — which is also
 * the only way it can go out as the sender's own HTML rather than as the markdown it was reduced to.
 */
export async function startDraft(
    ctx: ContainerContext,
    options: { message: Container; info: MessageInfo; subject: string; mode: ComposeMode }
): Promise<StartedDraft> {
    const thread = await conversationFor(ctx, options.message);
    const prepared = draftFor(options.mode, options.info, {
        subject: options.subject,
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
        attachmentIds: options.mode === "forward" ? await attachmentsOf(ctx, options.message) : [],
        quoteOnSend: true,
        queuedAt: null,
        sending: null
    };

    const draft = await ctx.containers.create({
        type: "mail-draft",
        parentId: thread.id,
        title: prepared.subject || "Draft",
        config: draftConfig(fields)
    });
    return { draft, thread };
}

/**
 * The files a forward carries.
 *
 * The sender's attachments only: a picture fetched out of the body on this reader's say-so is a file
 * of this message too (`loadImages`), and forwarding it as an enclosure would send somebody a
 * newsletter with its own layout bolted on the end as sixteen loose images. A picture the sender put
 * in the body is not one either ({@link isInlinePicture}): the quote carries it inline (`trail.ts`).
 */
async function attachmentsOf(ctx: ContainerContext, message: Container): Promise<string[]> {
    try {
        const page = await ctx.containers.children(message.id, { limit: 50 });
        return page.items
            .filter((child) => child.type === "file" && !text(child, "remoteUrl") && !isInlinePicture(child, message))
            .map((child) => child.id);
    } catch {
        return [];
    }
}
