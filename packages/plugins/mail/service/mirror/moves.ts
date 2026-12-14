import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { accountIndex, pathOfKey } from "./account-index.js";
import { isolatedRoles, numberAt, textAt } from "./config.js";
import { providerFor } from "./connection.js";
import type { MirrorContext } from "./context.js";

/**
 * Delete, Junk, Not junk and Empty (ADR 0164): mail moved or expunged on the server first, and only
 * what the server let go of taken out of the tree here — with deleting for good kept to the account's
 * owner.
 *
 * A module of its own because these are the mirror's only writes that travel upstream from a person's
 * click, and the owner check that guards them belongs beside them.
 */

/** What a person who may edit a shared account, but does not own it, is told when they ask to delete for good. */
const onlyTheOwnerExpunges = "Only the account's owner can delete mail for good";

/**
 * Mail by the mailbox it was read from — `fallbackPath` for one with none recorded — leaving out mail
 * with no mailbox or no uid on the server; each group in the order given.
 */
export function groupByUpstreamPath(messages: Container[], fallbackPath: string | undefined): Map<string, Container[]> {
    const byPath = new Map<string, Container[]>();
    for (const message of messages) {
        const path = textAt(message, "path") ?? fallbackPath;
        const uid = numberAt(message, "uid");
        if (!path || uid === undefined || uid <= 0) {
            continue;
        }
        byPath.set(path, [...(byPath.get(path) ?? []), message]);
    }
    return byPath;
}

/**
 * Whether the person a call runs for owns the account (ADR 0164).
 *
 * The owner is read from the platform rather than from anything the caller sent, and a call that
 * names nobody is not the owner: the safe reading of a caller this cannot identify.
 */
async function isOwner(client: PluginServiceClient, accountId: string, userId: string | undefined): Promise<boolean> {
    if (!userId) {
        return false;
    }
    return (await client.getContainer(accountId)).ownerId === userId;
}

/**
 * Delete, Junk and Not junk (ADR 0164): the mail moved on the server, then taken out of the tree here.
 *
 * **The server first, and only what it took is removed here.** A mail gone from this list and still
 * in the Inbox on the phone is the one state nothing would ever correct. The mail then arrives in its
 * new folder with the next pass, filed there the way the server filed it — in a conversation of that
 * folder's own, for Trash and Junk.
 *
 * Delete in Trash, or in an account whose server has no Trash, deletes for good. Not junk moves only
 * what is in Junk, back to the Inbox.
 *
 * **Deleting for good is the account owner's alone** (ADR 0164). Every call runs on the owner's IMAP
 * credential whoever asked for it, and a mail expunged upstream is past every trash there is — the
 * server's and this platform's. So `actingUserId`, the person the platform named in the envelope,
 * has to be the account's owner for that branch, and the whole call is refused before anything
 * moves when it is not. Moving to Trash, Junk and back stays open to whoever may edit the account.
 */
export async function moveMailUpstream(
    ctx: MirrorContext,
    accountId: string,
    messages: Container[],
    to: "trash" | "junk" | "inbox",
    fallbackPath?: string,
    actingUserId?: string
): Promise<number> {
    return ctx.exclusive(accountId, async () => {
        const mayExpunge = await isOwner(ctx.deps.client, accountId, actingUserId);
        const reached = await providerFor(ctx.deps, accountId);
        if (!reached) {
            throw new Error("This account is not configured");
        }
        const { provider } = reached;
        try {
            const folders = await provider.listFolders();
            const pathOf = (role: string) => folders.find((folder) => folder.specialUse === role)?.path;
            const junk = pathOf("junk");
            const destination = to === "inbox" ? (pathOf("inbox") ?? "INBOX") : pathOf(to);
            if (to === "junk" && !destination) {
                throw new Error("This account has no Junk folder");
            }

            const byPath = groupByUpstreamPath(messages, fallbackPath);

            if (
                to === "trash" &&
                !mayExpunge &&
                [...byPath.keys()].some((path) => !destination || path === destination)
            ) {
                throw new Error(onlyTheOwnerExpunges);
            }

            const moved: Container[] = [];
            for (const [path, group] of byPath) {
                const uids = group.map((message) => numberAt(message, "uid") ?? 0);
                if (to === "trash" && (!destination || path === destination)) {
                    await provider.deleteMessages(path, uids);
                } else if (!destination || path === destination || (to === "inbox" && path !== junk)) {
                    continue;
                } else {
                    await provider.moveMessages(path, uids, destination);
                }
                moved.push(...group);
            }
            await ctx.filer.removeMessages(moved);
            return moved.length;
        } finally {
            await provider.close();
        }
    });
}

/**
 * Empty Trash, or Junk (ADR 0164): every mail in the mailbox deleted for good, there and here.
 *
 * The account owner's alone, for the reason {@link moveMailUpstream} gives for deleting one mail for good
 * (ADR 0164).
 */
export async function emptyMailboxUpstream(
    ctx: MirrorContext,
    accountId: string,
    folder: Container,
    actingUserId?: string
): Promise<number> {
    const path = textAt(folder, "path");
    if (!path || !isolatedRoles.has(textAt(folder, "role") ?? "")) {
        throw new Error("Only Trash and Junk can be emptied");
    }
    if (!(await isOwner(ctx.deps.client, accountId, actingUserId))) {
        throw new Error(onlyTheOwnerExpunges);
    }
    return ctx.exclusive(accountId, async () => {
        const reached = await providerFor(ctx.deps, accountId);
        if (!reached) {
            throw new Error("This account is not configured");
        }
        try {
            await reached.provider.emptyFolder(path);
        } finally {
            await reached.provider.close();
        }
        // Every mail read from this mailbox, wherever it was filed — a folder emptied before Trash
        // kept conversations of its own may still have mail from it in a conversation elsewhere.
        const index = await accountIndex(ctx.deps.client, accountId);
        const messages = [...(await index.messages()).entries()]
            .filter(([key]) => pathOfKey(key) === path)
            .map(([, message]) => message);
        await ctx.filer.removeMessages(messages);
        const links: Container[] = [];
        for await (const child of ctx.deps.client.iterateChildren(folder.id)) {
            if (child.type === "link") {
                links.push(child);
            }
        }
        for (const link of links) {
            await ctx.deps.client.deleteContainer(link.id);
        }
        return messages.length;
    });
}
