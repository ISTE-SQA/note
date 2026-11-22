import type { JobControl } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import { ImapMailProvider } from "../imap.js";
import type { ImportReport } from "../mirror.js";
import type { MailProvider } from "../provider.js";
import { accountIndex, uidsMirroredFrom } from "./account-index.js";
import { hiddenPaths, numberAt, textAt } from "./config.js";
import { accountSettings } from "./connection.js";
import type { MirrorContext } from "./context.js";

/**
 * The whole-history import: every folder of an account walked backwards from its oldest mirrored mail
 * to its first, a page at a time, paced and resumable from a cursor on the folder (ADR 0027).
 *
 * A module of its own because it is the one deliberate exception to "nothing bulk-loads", with its
 * own cursor, page size and backstop, and runs as a job beside the ordinary pass rather than in it.
 */

/**
 * How many mails one page of a history import fetches.
 *
 * Bodies, with attachments — an order of magnitude heavier than a page of chat — so this is smaller
 * than the chat mirror's fifty and paced further apart. At the default pace it is about seven hundred
 * mails a minute, which is slower than a person scrolling and is the point (ADR 0027).
 */
export const importPage = 25;

/** The backstop on an import: pages, not mails. A quarter of a million of them at the size above. */
const MAX_IMPORT_PAGES = 10_000;

/**
 * The whole of an account's past, oldest-ward, paced (ADR 0027).
 *
 * The deliberate exception to "nothing bulk-loads", and the shape of the exception is what keeps
 * the risk register's line honest: it walks **backwards** from what is already here, a page every
 * couple of seconds, it can be stopped between pages, and it resumes from a cursor on the folder
 * rather than starting over. Nothing about the ordinary pass changes — that still takes a window
 * of what is new and no more.
 *
 * Every folder, because "import my mail" is not a question about `INBOX`. A folder that has
 * reached its first message is marked and skipped from then on, so a finished account costs one
 * listing of the tree and no upstream request at all.
 */
export async function importAccountHistory(
    ctx: MirrorContext,
    accountId: string,
    job: JobControl
): Promise<ImportReport> {
    const { account, settings } = await accountSettings(ctx.deps.client, accountId);
    if (!settings.host || !settings.username) {
        return { stored: 0, folders: 0, complete: false, cancelled: false };
    }

    const folders = await foldersOwingHistory(ctx, account);
    if (folders.length === 0) {
        return { stored: 0, folders: 0, complete: true, cancelled: false };
    }

    const provider = ctx.deps.connect?.(settings) ?? new ImapMailProvider(settings);
    let stored = 0;
    let complete = true;
    try {
        // Only folders the server still has. A container outlives its mailbox — the forward pass
        // lists folders and simply stops reaching a deleted one — but the import walks containers,
        // and asking the server to select a mailbox that is gone fails on every import, for ever.
        // One listing per run, which is what the forward pass pays every minute anyway.
        const upstream = new Set(
            (await provider.listFolders()).filter((entry) => !entry.noSelect).map((entry) => entry.path)
        );
        for (const folder of folders) {
            if (job.cancelled) {
                return { stored, folders: folders.length, complete: false, cancelled: true };
            }
            if (!upstream.has(textAt(folder, "path") ?? "")) {
                continue;
            }
            try {
                const done = await importFolder(ctx, provider, account, folder, job);
                stored += done.stored;
                complete &&= done.complete;
            } catch (error) {
                // One mailbox that refuses — a permission, a folder deleted since it was listed —
                // is not a reason to abandon the rest of somebody's mail.
                ctx.deps.logger.warn(`could not import the history of ${folder.title}`, error);
                complete = false;
            }
        }
    } finally {
        await provider.close();
    }
    return { stored, folders: folders.length, complete, cancelled: job.cancelled };
}

/** The account's folders whose history is still to be walked: neither unticked, nor drafts, nor finished. */
async function foldersOwingHistory(ctx: MirrorContext, account: Container): Promise<Container[]> {
    const folders: Container[] = [];
    const unwanted = hiddenPaths(account);
    for await (const child of ctx.deps.client.iterateChildren(account.id)) {
        const path = textAt(child, "path");
        // A folder the account unticked is not imported (ADR 0155). One hidden for being empty has
        // nothing to import, and the walk would learn that in a single listing and mark it done.
        if (child.type !== "mail-folder" || !path || unwanted.has(path)) {
            continue;
        }
        // **Never the drafts mailbox** (ADR 0164). Its messages are unsent mail, and `storeMessage`
        // would file each one as a received message in a conversation of its own — which is what
        // "my Drafts folder is full of ordinary mail" was, because the pass that turns drafts
        // mirrored as mail back into drafts runs once per account and an import runs after it.
        if (textAt(child, "role") === "drafts") {
            continue;
        }
        if (configOf(child).historyComplete !== true) {
            folders.push(child);
        }
    }
    return folders;
}

/**
 * One folder, from its oldest mirrored mail back to its first (ADR 0027).
 *
 * The listing is asked for **once** and walked from the end. `SEARCH ALL` answers with uids —
 * numbers, so even an enormous mailbox is a few hundred kilobytes — and every page after that is
 * an exact `UID FETCH` of the twenty-five below the cursor. The alternative, a search per page,
 * asks the expensive question a thousand times to answer the cheap one.
 *
 * `oldestUid` is the cursor and it is **the lowest uid asked for**, not the lowest one that came
 * back: mail is deleted, so a page can yield nothing at all, and a cursor taken from what arrived
 * would ask for the same empty window until somebody noticed the traffic.
 */
async function importFolder(
    ctx: MirrorContext,
    provider: MailProvider,
    account: Container,
    folder: Container,
    job: JobControl
): Promise<{ stored: number; complete: boolean }> {
    const path = textAt(folder, "path");
    if (!path) {
        return { stored: 0, complete: true };
    }
    await job.pace();
    const listing = await provider.listUids(path);
    if (listing.uids.length === 0) {
        await markComplete(ctx, folder);
        return { stored: 0, complete: true };
    }

    let current = await ctx.deps.client.getContainer(folder.id);
    const uidValidity = numberAt(current, "uidValidity");
    // A rebuilt mailbox has uids that mean nothing. The cursor goes with them.
    const rebuilt = uidValidity !== undefined && listing.uidValidity !== uidValidity;
    let cursor: number = rebuilt ? Number.NaN : (numberAt(current, "oldestUid") ?? Number.NaN);

    // The index is the account's, not the folder's — a mail being filed here may belong to a
    // conversation that started somewhere else — and it is built once for the whole import
    // rather than per page.
    const index = await accountIndex(ctx.deps.client, account.id);

    if (Number.isNaN(cursor)) {
        // Where the import starts: below the oldest mail this folder already holds. Derived from
        // the tree rather than stored, because a folder mirrored before this existed has no
        // cursor and its window is exactly the thing not to fetch again.
        const mirrored = uidsMirroredFrom(await index.messages(), path);
        cursor = mirrored.length > 0 ? Math.min(...mirrored) : Number.POSITIVE_INFINITY;
    }

    let stored = 0;
    for (let page = 0; page < MAX_IMPORT_PAGES; page += 1) {
        if (job.cancelled) {
            return { stored, complete: false };
        }
        const below = listing.uids.filter((uid) => uid < cursor);
        if (below.length === 0) {
            await markComplete(ctx, current);
            return { stored, complete: true };
        }
        await job.pace();
        const wanted = below.slice(-importPage);
        const messages = await provider.fetchUids(path, wanted);
        // Unlike the forward pass there is no mark to hold back: a mail that will not
        // store is skipped, and the cursor moves past it, because the alternative is an
        // import that stops for ever on one malformed message from 2014.
        stored += await ctx.filer.storeEach(current, messages, path, account, index);
        job.progress(messages.length);
        cursor = wanted[0]!;
        current = await storeCursor(ctx, current, cursor, rebuilt ? listing.uidValidity : undefined);
    }
    ctx.deps.logger.warn(`${path}: stopping after ${MAX_IMPORT_PAGES} pages of history`);
    return { stored, complete: false };
}

/**
 * An import's cursor written on the folder, with the mailbox's new `uidValidity` beside it when one
 * is given (a rebuilt mailbox); answers the folder as written.
 */
async function storeCursor(
    ctx: MirrorContext,
    folder: Container,
    oldestUid: number,
    uidValidity: number | undefined
): Promise<Container> {
    return await ctx.deps.client.updateContainer(folder.id, {
        config: {
            ...configOf(folder),
            oldestUid,
            ...(uidValidity !== undefined ? { uidValidity } : {})
        }
    });
}

/**
 * "There is nothing older here."
 *
 * Written on the folder so a finished import costs nothing to repeat. It is dropped by the same
 * check that drops the cursor — a mailbox whose `UIDVALIDITY` has changed is one whose history
 * has to be walked again.
 *
 */
async function markComplete(ctx: MirrorContext, folder: Container): Promise<void> {
    if (configOf(folder).historyComplete === true) {
        return;
    }
    await ctx.deps.client.updateContainer(folder.id, {
        config: { ...configOf(folder), historyComplete: true }
    });
}
