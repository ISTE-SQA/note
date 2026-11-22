import type { ContainerContext, RevealTarget, SearchScope } from "@note/plugin-api";

/**
 * The mail client mounted for one container context, so that a search hit can be shown **in it**
 * (ADR 0028).
 *
 * A mirrored mail opened on its own is a message with no folder around it, no conversation above it
 * and nothing to reply with. What knows how to show one is the account view — the rail, the list and
 * the reading pane — so `mail-account` captures its subtree's search results, and this is how the
 * container type reaches the view that has to do the showing.
 *
 * Two registries, because mail has two levels and only one of them has a context to be keyed by:
 *
 * - the **account** (and a folder opened as a tab of its own) is a mounted instance with a
 *   `ContainerContext`, keyed by it exactly as the RocketChat client and the document editor are;
 * - the **conversation** in the reading pane is mounted by `ui.embed`, which gives it a context of
 *   its own that nothing outside it holds. It is reached by the container it is drawing instead.
 */

/** Where a hit lands in the client: a folder on the rail, a row in the list, a mail inside it. */
export interface MailTarget {
    /** The folder to select on the rail. Always a direct child of the account, or nothing is shown. */
    folderId: string;
    /**
     * The row to open beside the list: a conversation, or a mail that is still on its own.
     *
     * Absent when the hit **is** the folder, and then selecting it is the whole of showing it.
     */
    rowId?: string;
    /** The message inside that row to expand and scroll to, when the row is a conversation. */
    messageId?: string;
    /** What the reader's header says until the list has a row of its own to read it from. */
    subject: string;
}

export interface MailNavigator {
    /**
     * Shows `target`, and answers whether it could.
     *
     * `false` when the view cannot: a pane too narrow to hold a list beside the rail, a folder that
     * is not on this account's rail, an account whose folders have not arrived. The shell then opens
     * the hit's own container in a tab, which is what happened before any of this existed.
     */
    reveal(target: MailTarget): boolean | Promise<boolean>;
    /**
     * Which containers a search in this view should ask about, nearest first (ADR 0059).
     *
     * Answered by the **view** rather than by the container type, for the same reason `reveal` is: an
     * account is one container holding every folder, so the type sees the same subtree whether a mail
     * is open in the reading pane or nothing is. Only the client knows which — and it knows the
     * subject and the mailbox's name, which is what the sections are headed with.
     */
    scopes?(): SearchScope[];
}

const navigators = new WeakMap<ContainerContext, MailNavigator>();

/**
 * The same clients again, as a set — for a request that has no context to name one with.
 *
 * {@link navigatorFor} is right for a search hit: the shell knows which view captured it and hands that
 * view's context over. A **composer** has nothing of the kind. A draft in a reading pane is mounted by
 * `ui.embed` with a context of its own, and the client around it is not reachable from inside — so
 * "take me back to the inbox once this has gone" cannot be addressed and has to be offered instead.
 *
 * Strong references, unlike the map's keys, and therefore unregistered rather than collected — which is
 * what {@link registerNavigator}'s returned function already did for the map and now does for both.
 */
const clients = new Set<MailNavigator>();

/**
 * **Exactly one registrar per context.** The account view mounts `MailList` with its own `ctx`, so
 * both would otherwise write the same key. The list registers only when it *is* the container's view
 * — when it was given no `folderId` — and the account always does.
 */
export function registerNavigator(ctx: ContainerContext, navigator: MailNavigator): () => void {
    navigators.set(ctx, navigator);
    clients.add(navigator);
    return () => {
        clients.delete(navigator);
        if (navigators.get(ctx) === navigator) {
            navigators.delete(ctx);
        }
    };
}

/** The navigator a view has registered, if it has. */
export function navigatorFor(ctx: ContainerContext): MailNavigator | undefined {
    return navigators.get(ctx);
}

/**
 * Sends whichever mounted client is showing this folder's account to it, and says whether one went.
 *
 * Offered to each in turn rather than addressed to one, for the reason {@link clients} exists. The
 * refusals do the discriminating and they are the refusals `reveal` already makes: a client showing a
 * different account has this folder on no rail of its own, and a pane too narrow to hold a list has
 * nowhere to show a folder at all. Both answer `false`, and a caller that runs out of clients has
 * learnt that the folder has to be opened as a tab.
 *
 * `false` is therefore not a failure — it is the ordinary answer when the composer is a tab of its own,
 * which is the case this cannot tell apart from the inside.
 */
export async function showFolder(target: MailTarget): Promise<boolean> {
    for (const navigator of clients) {
        if (await navigator.reveal(target)) {
            return true;
        }
    }
    return false;
}

/** One conversation on screen, wherever it is drawn: a tab of its own, or a folder's reading pane. */
export interface ThreadNavigator {
    /**
     * Expands `messageId` and scrolls to it. `false` when this conversation does not hold it.
     *
     * `only` collapses everything else: a row of a folder was clicked, and that row is one mail — the
     * one sent in March, not the reply that arrived since. A search hit leaves the rest as it was,
     * because it is a place to look inside a conversation somebody may already be reading.
     */
    show(messageId: string, options?: RevealOptions): boolean;
}

export interface RevealOptions {
    only?: boolean;
}

/**
 * Keyed by the conversation, and a **set** of them.
 *
 * The same thread can be drawn twice at once — read in a folder's split in one tab and open on its
 * own in another — and there is nothing here that can tell which of the two the reader is looking at.
 * Both are shown, which is harmless: expanding a message in a conversation somebody has open is not
 * a wrong thing to have done, only a redundant one.
 */
const threads = new Map<string, Set<ThreadNavigator>>();

/** Adds a conversation's navigator to those open on it; the returned function takes it away again. */
export function registerThread(containerId: string, navigator: ThreadNavigator): () => void {
    const set = threads.get(containerId) ?? new Set<ThreadNavigator>();
    set.add(navigator);
    threads.set(containerId, set);
    return () => {
        set.delete(navigator);
        if (set.size === 0) {
            threads.delete(containerId);
        }
    };
}

/**
 * A message asked for in a conversation that is **about to be drawn**.
 *
 * The account selects a folder, the list mounts, and the reading pane embeds the conversation — three
 * asynchronous steps, at the end of which the thing that can scroll finally exists. Rather than wait
 * for it with a timer, the request is left here and the conversation picks it up as it loads. A live
 * conversation is told directly; this is only for the one that is not there yet.
 */
const pending = new Map<string, { messageId: string; only: boolean; at: number }>();

/**
 * Long enough to cover a mount over a websocket, short enough that a request nobody consumed cannot
 * jump a conversation somebody opens by hand a minute later.
 */
const PENDING_TTL = 30_000;

/**
 * Shows `messageId` in a conversation that is **already drawn**, and says whether one was.
 *
 * `false` has two causes worth telling apart at the call site, which is why this does not queue on
 * its own: the conversation is not on screen *yet* — the account has just asked for it and three
 * mounts have to happen first — or it is on screen and does not hold that message at all. The first
 * wants {@link queueMessage}; the second wants the shell's fallback.
 */
export function showInThread(threadId: string, messageId: string, options: RevealOptions = {}): boolean {
    for (const navigator of threads.get(threadId) ?? []) {
        if (navigator.show(messageId, options)) {
            return true;
        }
    }
    return false;
}

/** Leaves the request for a conversation that has not been drawn yet. Replaces any earlier one. */
export function queueMessage(threadId: string, messageId: string, options: RevealOptions = {}): void {
    pending.set(threadId, { messageId, only: options.only === true, at: Date.now() });
}

/** What was asked for while this conversation was still mounting. Consumed once. */
export function takeRevealed(threadId: string): { messageId: string; only: boolean } | undefined {
    const request = pending.get(threadId);
    if (!request) {
        return undefined;
    }
    pending.delete(threadId);
    return Date.now() - request.at < PENDING_TTL ? { messageId: request.messageId, only: request.only } : undefined;
}

/**
 * The mail a hit is **in**, for a conversation asked to show one of its own.
 *
 * A hit on a message is that message; a hit on an attachment is the mail carrying it, which is the
 * entry above it in the ancestry. Separate from {@link targetOf} because a thread showing its own
 * search results has no need of a folder and must not be refused for the want of one — a path the
 * ACL trimmed above the conversation is still a path with the message in it.
 */
export function messageOf(hit: Pick<RevealTarget, "containerId" | "type" | "path">): string | undefined {
    if (hit.type === "mail-message") {
        return hit.containerId;
    }
    const path = hit.path ?? [];
    for (let index = path.length - 1; index >= 0; index -= 1) {
        if (path[index]!.type === "mail-message") {
            return path[index]!.id;
        }
    }
    return undefined;
}

/**
 * Where a search hit sits in the client, worked out from the ancestry the hit already carries
 * (ADR 0028).
 *
 * The server populates `path` root-first so a result list can draw a breadcrumb without a request per
 * hit, and it is the same list capture was resolved from — so this costs nothing and reaches the
 * network not at all.
 *
 * The chain read here is the ancestry **plus the hit itself**, because the hit is as often the row as
 * it is something inside one. What comes out of it:
 *
 * ```
 * … / account / folder                        a folder      → select it, nothing beside it
 * … / account / folder / message              a lone mail   → the row is the mail
 * … / account / folder / thread               a conversation→ the row is the thread
 * … / account / folder / thread / message     a mail in one → the row is the thread, expand the mail
 * … / account / folder / thread / message / file  an attachment → the same, on the mail holding it
 * ```
 *
 * The **innermost** folder, because that is the one the mail is actually in. A nested folder is not on
 * the account's rail, and the account's own `reveal` is what refuses that — here it is simply the
 * truth about where the mail lives.
 */
export function targetOf(hit: Pick<RevealTarget, "containerId" | "type" | "title" | "path">): MailTarget | undefined {
    const chain = [...(hit.path ?? []), { id: hit.containerId, type: hit.type, title: hit.title }];
    let folder = -1;
    for (let index = chain.length - 1; index >= 0; index -= 1) {
        if (chain[index]!.type === "mail-folder") {
            folder = index;
            break;
        }
    }
    if (folder < 0) {
        // The account itself, a contact, something filed outside the mailbox: nothing this view
        // navigates by. The shell opens it in a tab of its own, beside the client capture put up.
        return undefined;
    }
    const row = chain[folder + 1];
    if (!row) {
        return { folderId: chain[folder]!.id, subject: chain[folder]!.title };
    }
    const inside = chain[folder + 2];
    return {
        folderId: chain[folder]!.id,
        rowId: row.id,
        // Only a mail is expandable in a conversation. A draft is drawn at the foot of the thread
        // whatever else is open, and an attachment is reached through the mail carrying it — which is
        // the entry above it, and is what this already names.
        ...(row.type === "mail-thread" && inside?.type === "mail-message" ? { messageId: inside.id } : {}),
        subject: row.title
    };
}
