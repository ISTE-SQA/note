import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { isolatedRoles, numberAt, textAt } from "./config.js";

/**
 * The account's index: what is already mirrored into an account, keyed the way a mail arriving has to
 * ask about it — conversations by thread key, each folder's links, and every message by the mailbox
 * and uid it was read from.
 *
 * A module of its own because every part of a pass that files mail or reads flags asks it, and how it
 * is built — once, lazily, and the messages only when somebody needs them — is what keeps a quiet pass
 * from listing anything at all (ADR 0027).
 */

/**
 * What is already in this account, keyed the way a mail arriving has to ask about it.
 *
 * Built once per pass from the same listings each folder needed anyway, and *mutated* as the pass goes
 * — a mail that starts a conversation in `INBOX` is the conversation the reply lands in ten lines
 * later, and re-reading the folder to discover that would be a listing per message.
 */
export interface AccountIndex {
    /** Conversations by thread key, wherever in the account they live. */
    threads: Map<string, Container>;
    /** Per folder, what it already links to — so a re-read window does not stack up second links. */
    links: Map<string, Set<string>>;
    /** Conversations in Trash and Junk, per folder: the ones {@link isolatedRoles} keeps out of `threads`. */
    isolated: Map<string, Map<string, Container>>;
    /**
     * Every mirrored message by the mailbox and uid it came *from*, `path:uid` (ADR 0027) — built on
     * the first call and kept, or never built at all.
     *
     * The key is the upstream identity rather than the container's parent, because a conversation is
     * account-wide: the reply filed by the server in `Sent` sits here inside the thread in `INBOX`.
     *
     * **A function, and that is the whole of what makes it affordable.** Only the flag pass needs it,
     * and only when a flag has actually moved; filing new mail needs the conversations above and
     * never this. It used to be built by listing the children of every thread in the account, which
     * with a mail per conversation (ADR 0027) is a listing per mail — so it is one paged scan of the
     * platform's messages instead, filtered to the conversations this account holds.
     */
    messages: () => Promise<Map<string, Container>>;
    /** Every conversation of this account, by id — Trash's and Junk's too. */
    conversations: Set<string>;
}

/** The mailbox half of a `path:uid` key: everything before the last colon, since a path may hold one. */
export function pathOfKey(key: string): string {
    return key.slice(0, key.lastIndexOf(":"));
}

/** The uids of the mail the index holds from mailbox `path`, in the index's order. */
export function uidsMirroredFrom(messages: Map<string, Container>, path: string): number[] {
    return [...messages.keys()]
        .filter((key) => pathOfKey(key) === path)
        .map((key) => Number(key.slice(path.length + 1)))
        .filter((uid) => Number.isFinite(uid));
}

/** The upstream identity of one mirrored mail, as the index keys it. */
export function uidKey(path: string, uid: number): string {
    return `${path}:${uid}`;
}

/** The conversations a mail arriving in `folder` may join: the account's, or Trash's and Junk's own. */
export function conversationsFor(index: AccountIndex, folder: Container): Map<string, Container> {
    if (!isolatedRoles.has(textAt(folder, "role") ?? "")) {
        return index.threads;
    }
    let own = index.isolated.get(folder.id);
    if (!own) {
        own = new Map();
        index.isolated.set(folder.id, own);
    }
    return own;
}

/**
 * Everything already mirrored into this account, by conversation.
 *
 * One listing per folder, which is what each folder used to do for itself. The saving is not the
 * point; being able to answer "where is this conversation" across folders is.
 */
export async function indexAccount(client: PluginServiceClient, folders: Container[]): Promise<AccountIndex> {
    const threads = new Map<string, Container>();
    const links = new Map<string, Set<string>>();
    const isolated = new Map<string, Map<string, Container>>();
    /** Every conversation of this account, by id: what tells its messages from another's. */
    const mine = new Set<string>();
    for (const folder of folders) {
        const linked = new Set<string>();
        const own = isolatedRoles.has(textAt(folder, "role") ?? "") ? new Map<string, Container>() : undefined;
        for await (const child of client.iterateChildren(folder.id)) {
            if (child.type === "link") {
                if (child.linkTo) {
                    linked.add(child.linkTo);
                }
                continue;
            }
            if (child.type !== "mail-thread") {
                continue;
            }
            mine.add(child.id);
            const key = textAt(child, "threadKey");
            if (key) {
                (own ?? threads).set(key, child);
            }
        }
        links.set(folder.id, linked);
        if (own) {
            isolated.set(folder.id, own);
        }
    }
    let building: Promise<Map<string, Container>> | undefined;
    return {
        threads,
        links,
        isolated,
        messages: () => (building ??= indexMessages(client, mine)),
        conversations: mine
    };
}

/**
 * Every mirrored message of this account, by the mailbox and uid it was read from.
 *
 * One paged scan of the platform's `mail-message` containers rather than a listing per
 * conversation. It is instance-wide, which is why it is filtered by the conversations found
 * above: two accounts each with an `INBOX` both hold a mail at uid 1, and keying them by path
 * alone would let one account's read state be written onto the other's mail.
 */
async function indexMessages(client: PluginServiceClient, threads: Set<string>): Promise<Map<string, Container>> {
    const messages = new Map<string, Container>();
    for await (const message of client.iterateByType("mail-message", { limit: 500 })) {
        // A message in the trash is not a mirrored message. It matters in three places at once:
        // a flag must not be written onto one, emptying a mailbox must not re-delete one, and the
        // reconcile has to count it as absent — which is the whole of what makes a mail deleted
        // here and still on the server come back, as a one-way mirror says it should (§4.3).
        if (!message.parentId || !threads.has(message.parentId) || message.deletedAt) {
            continue;
        }
        const path = textAt(message, "path");
        const uid = numberAt(message, "uid");
        if (path && typeof uid === "number" && uid > 0) {
            messages.set(uidKey(path, uid), message);
        }
    }
    return messages;
}

/** The whole account's index, for a caller that has no pass around it. */
export async function accountIndex(client: PluginServiceClient, accountId: string): Promise<AccountIndex> {
    const folders: Container[] = [];
    for await (const child of client.iterateChildren(accountId)) {
        if (child.type === "mail-folder") {
            folders.push(child);
        }
    }
    return indexAccount(client, folders);
}
