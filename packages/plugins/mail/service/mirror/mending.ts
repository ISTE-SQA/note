import { configOf, type Container } from "@note/protocol";
import {
    FILED_VERSION,
    isFiled,
    messageIdsIn,
    readSummary,
    summarise,
    threadDates,
    withSummary
} from "../../src/lib/thread.js";
import { isolatedRoles, numberAt, textAt } from "./config.js";
import type { MirrorContext } from "./context.js";
import { linkDates } from "./filing.js";

/**
 * The one-off repairs of what an older mirror stored and a fixed one can no longer produce:
 * conversations under a mangled key, links and conversations dated by the mirror rather than by their
 * mail, and mail with no row in the folder it arrived in — each under a version mark on the account.
 *
 * A module of its own because these share one walk of the account and one write budget per pass, and
 * none of them runs once its mark is reached.
 */

/**
 * Which reading of "the conversations in this account have been re-keyed" the mark on it is (see
 * {@link mendAccount}).
 *
 * A version rather than a flag, for the same reason the gap check is one: a repair has to be able to
 * run again when a later fix reaches further.
 *
 * - **1**: conversations keyed by a whole `References` header, because the client that sent it
 *   separated the ids with commas and nothing could split them apart again.
 */
const MENDED_KEYS = 1;

/**
 * Which reading of "the links in this account are dated by their mail" the mark on it is.
 *
 * - **1**: links written before {@link linkDates}, which carry the moment the mirror created them.
 *   A folder asked for newest-first — which is how a mail list reads one — put every pointer to a
 *   mail imported this afternoon above mail that actually arrived today.
 * - **2**: the links the first reading left undated. It marked an account done whether or not its
 *   writes landed, and the links the conversation-joining repair wrote on the same night were created
 *   without dates — so a folder kept a handful of mails from August above everything since Sunday,
 *   with nothing left that would ever look at them again.
 */
const MENDED_LINK_DATES = 2;

/**
 * How many rows one pass of a repair writes before leaving the rest to the next.
 *
 * Two hundred because the platform's write budget is six hundred a minute for a caller
 * (`API_RATE_LIMIT`) and a pass has its own mail to file inside the same minute. A mailbox with
 * thousands of conversations in it is therefore mended over some minutes, which is the right trade:
 * nothing here is urgent, and a repair that spends the account's whole budget is a repair that stops
 * mail arriving while it runs.
 */
const MENDED_PER_PASS = 200;

/**
 * Which reading of "the conversations in this account are dated by their mail" the mark on it is.
 *
 * - **1**: conversations mirrored before ADR 0184 gave a container the source's own dates. They
 *   carry none, so the platform orders them by when this service last wrote the row — which is the
 *   order an import happened to run in, and has nothing to do with when anybody wrote the mail.
 */
const MENDED_THREAD_DATES = 1;

/**
 * Which reading of "every mail in this account is a row of the folder it arrived in" the mark on it
 * is — see {@link FILED_VERSION}, which each conversation carries once its mail is linked.
 *
 * - **1**: conversations mirrored while a folder's row for a conversation living in it stood for
 *   every mail of it that arrived there. Their later mail in that folder has no link, so `Sent`
 *   showed the first thing you sent in a thread and never the rest.
 */
const MENDED_FILED = 1;

/**
 * Whether the dates a repair would write are the ones already there, compared as instants.
 *
 * Only the fields it would write: a summary written before it recorded the first message says
 * nothing about when a conversation started, and a start the migration backfilled is not a
 * disagreement with that silence. And as instants, because the platform reads its own column back as
 * `…T11:00:00.000Z` whatever it was written as (ADR 0184). Either mistake makes a row that is already
 * right look wrong on every pass — which, under a per-pass bound, is a repair that rewrites the same
 * two hundred rows every minute and never reaches the rest.
 */
function datedAlready(
    row: { sourceCreatedAt?: string | null; sourceUpdatedAt?: string | null },
    dates: { sourceCreatedAt?: string; sourceUpdatedAt?: string }
): boolean {
    const same = (stored: string | null | undefined, wanted: string | undefined): boolean =>
        wanted === undefined || (!!stored && Date.parse(stored) === Date.parse(wanted));
    return same(row.sourceCreatedAt, dates.sourceCreatedAt) && same(row.sourceUpdatedAt, dates.sourceUpdatedAt);
}

/** The folders by the mailbox path each mirrors; a folder with none is left out, a later one wins a tie. */
function foldersByPath(folders: Container[]): Map<string, Container> {
    const byPath = new Map<string, Container>();
    for (const folder of folders) {
        const path = textAt(folder, "path");
        if (path) {
            byPath.set(path, folder);
        }
    }
    return byPath;
}

/** What {@link mendAccount}'s walk of the folders found. */
interface MendingWalk {
    /** Conversations by key, in the scope they may be joined across — Trash and Junk keep theirs. */
    scopes: Map<string, Map<string, Container>>;
    broken: { thread: Container; folder: Container; scope: string }[];
    /** Every conversation of the account, for the dates below — the walk passes them anyway. */
    conversations: Container[];
    /** Links by what they point at: a message that moves takes its folder's rows with it. */
    links: Map<string, Container[]>;
}

/**
 * What a fixed mirror can no longer produce, mended in the mail that is already here.
 *
 * Two repairs, one walk of the account, each under a version of its own:
 *
 * - **Conversations filed under a mangled key** ({@link MENDED_KEYS}). A conversation is keyed by
 *   the first id of a mail's `References`, and until {@link messageIdsIn} existed a header whose
 *   ids were separated by commas rather than spaces could not be split — the whole list became
 *   "the first id". Every such mail opened a conversation of its own under a key no other mail
 *   would ever produce, so a chain split at whichever reply first carried two references. The
 *   mangled key **contains** the id it should have been, so each of these can be put back
 *   without going to the server for a single header.
 * - **Links dated by the mirror rather than by their mail** ({@link MENDED_LINK_DATES}). See
 *   {@link linkDates}: a folder read newest-first is read by the rows' own dates, and a pointer
 *   to a mail from 2019 carrying the afternoon it was imported sorts as today.
 *
 * **Once per account, not every pass**, because nothing makes either any more — unlike the
 * drafts tidy, which repairs something the product itself keeps doing. The walk costs one
 * listing per folder, which is exactly what an ordinary pass is built not to do.
 */
export async function mendAccount(ctx: MirrorContext, account: Container, folders: Container[]): Promise<void> {
    const keysOwed = (numberAt(account, "threadKeysMended") ?? 0) < MENDED_KEYS;
    const datesOwed = (numberAt(account, "linkDatesMended") ?? 0) < MENDED_LINK_DATES;
    const threadsOwed = (numberAt(account, "threadDatesMended") ?? 0) < MENDED_THREAD_DATES;
    const filedOwed = (numberAt(account, "mailFiledMended") ?? 0) < MENDED_FILED;
    if (!keysOwed && !datesOwed && !threadsOwed && !filedOwed) {
        return;
    }

    const { scopes, broken, conversations, links } = await walkForMending(ctx, folders);

    if (keysOwed) {
        await mendKeys(ctx, account, broken, scopes, links);
    }

    /*
     * The conversations first, and the links only once they are done — a link takes its dates
     * from what it points at, and one pass spending both budgets is a pass spending the minute's
     * six hundred writes on repairs while mail is arriving.
     */
    const threaded = threadsOwed ? await mendThreadDates(ctx, conversations) : false;
    const dated = datesOwed && (threaded || !threadsOwed) ? await mendLinkDates(ctx, links) : false;
    // Last, and only once the dates are settled, for the same reason the links wait for the
    // conversations: one repair's budget per pass.
    const settled = (!threadsOwed || threaded) && (!datesOwed || dated);
    const filed = filedOwed && settled ? await mendFiled(ctx, conversations, folders, links) : false;
    const current = await ctx.deps.client.getContainer(account.id);
    await ctx.deps.client.updateContainer(current.id, {
        config: {
            ...configOf(current),
            ...(keysOwed ? { threadKeysMended: MENDED_KEYS } : {}),
            ...(threaded ? { threadDatesMended: MENDED_THREAD_DATES } : {}),
            // Only when the whole of it was walked: a pass that stopped at its bound leaves the
            // mark where it was, and the next one carries on with what is left.
            ...(dated ? { linkDatesMended: MENDED_LINK_DATES } : {}),
            ...(filed ? { mailFiledMended: MENDED_FILED } : {})
        }
    });
}

/**
 * One walk of the account's folders for {@link mendAccount}: its conversations by key per scope,
 * those filed under a key nothing can match, all of them for the date repairs, and the links by
 * what they point at.
 */
async function walkForMending(ctx: MirrorContext, folders: Container[]): Promise<MendingWalk> {
    /** Conversations by key, in the scope they may be joined across — Trash and Junk keep theirs. */
    const scopes = new Map<string, Map<string, Container>>();
    const broken: { thread: Container; folder: Container; scope: string }[] = [];
    /** Every conversation of the account, for the dates below — the walk passes them anyway. */
    const conversations: Container[] = [];
    /** Links by what they point at: a message that moves takes its folder's rows with it. */
    const links = new Map<string, Container[]>();
    for (const folder of folders) {
        const scope = isolatedRoles.has(textAt(folder, "role") ?? "") ? folder.id : "";
        const known = scopes.get(scope) ?? new Map<string, Container>();
        scopes.set(scope, known);
        for await (const child of ctx.deps.client.iterateChildren(folder.id)) {
            if (child.type === "link" && child.linkTo) {
                links.set(child.linkTo, [...(links.get(child.linkTo) ?? []), child]);
                continue;
            }
            if (child.type !== "mail-thread") {
                continue;
            }
            const key = textAt(child, "threadKey");
            if (!key) {
                continue;
            }
            conversations.push(child);
            if (messageIdsIn(key).length > 1) {
                broken.push({ thread: child, folder, scope });
            } else if (!known.has(key)) {
                known.set(key, child);
            }
        }
    }
    return { scopes, broken, conversations, links };
}

/**
 * Puts each conversation filed under a mangled key back under the key it should have had: joined
 * to the conversation already there, or re-keyed where it stands ({@link MENDED_KEYS}).
 */
async function mendKeys(
    ctx: MirrorContext,
    account: Container,
    broken: MendingWalk["broken"],
    scopes: MendingWalk["scopes"],
    links: MendingWalk["links"]
): Promise<void> {
    if (broken.length > 0) {
        ctx.deps.logger.info(`${account.title}: ${broken.length} conversation(s) under a key nothing can match`);
    }
    for (const { thread, folder, scope } of broken) {
        const key = messageIdsIn(textAt(thread, "threadKey"))[0];
        if (!key) {
            continue;
        }
        const known = scopes.get(scope) ?? new Map<string, Container>();
        const target = known.get(key);
        if (!target || target.id === thread.id) {
            // Nothing here to join it to: re-keyed where it stands, so that the answer to it
            // — and the older half of it, if the import is still walking backwards — lands
            // in it.
            known.set(key, await rekey(ctx, thread, key));
            continue;
        }
        await joinConversation(ctx, thread, target, folder, key, links).catch((error: unknown) => {
            ctx.deps.logger.warn(`could not join ${thread.title} to the conversation it belongs to`, error);
        });
    }
}

/**
 * Every mail given its row in the folder it arrived in, and whether that was all of them
 * ({@link MENDED_FILED}).
 *
 * A conversation mirrored before {@link FILED_VERSION} has links only for the mail that arrived
 * somewhere other than where the conversation lives. This lists each such conversation once,
 * links whatever of its mail has no row in its own folder, and marks the conversation filed —
 * which is what takes the conversation's own row out of the list, now that its mail has rows.
 *
 * Bounded at {@link MENDED_PER_PASS} writes, and resumable by the mark on each conversation: one
 * already filed is passed over without a request, so each pass starts where the last one stopped.
 */
async function mendFiled(
    ctx: MirrorContext,
    conversations: Container[],
    folders: Container[],
    links: Map<string, Container[]>
): Promise<boolean> {
    const byPath = foldersByPath(folders);
    let written = 0;
    let mended = 0;
    for (const thread of conversations) {
        if (isFiled(thread)) {
            continue;
        }
        if (written >= MENDED_PER_PASS) {
            ctx.deps.logger.info(`filed the mail of ${mended} conversation(s); more to do on the next pass`);
            return false;
        }
        // Read again: joining a split conversation above may have emptied and removed it.
        const current = await ctx.deps.client.getContainer(thread.id).catch(() => undefined);
        if (!current || current.deletedAt || isFiled(current)) {
            continue;
        }
        written += await fileConversation(ctx, current, byPath, links);
        mended += 1;
    }
    if (mended > 0) {
        ctx.deps.logger.info(`filed the mail of ${mended} conversation(s) in the folders it arrived in`);
    }
    return true;
}

/**
 * One conversation of {@link mendFiled}: a row in its own folder for each of its mail that has none,
 * then the conversation marked filed. Answers the writes made, the mark included.
 */
async function fileConversation(
    ctx: MirrorContext,
    current: Container,
    byPath: Map<string, Container>,
    links: Map<string, Container[]>
): Promise<number> {
    let written = 0;
    for await (const child of ctx.deps.client.iterateChildren(current.id)) {
        if (child.type !== "mail-message") {
            continue;
        }
        // A mail read from a mailbox this account no longer mirrors has no folder to be a row
        // of; the conversation is still filed, because there is nothing more to do for it.
        const folder = byPath.get(textAt(child, "path") ?? "");
        const held = links.get(child.id) ?? [];
        if (!folder || held.some((link) => link.parentId === folder.id)) {
            continue;
        }
        const link = await ctx.filer.rowFor(folder, child, current.id);
        links.set(child.id, [...held, link]);
        written += 1;
    }
    await ctx.deps.client.updateContainer(current.id, {
        config: { ...configOf(current), filed: FILED_VERSION }
    });
    return written + 1;
}

/**
 * Every conversation dated by the mail in it, and whether that was all of them.
 *
 * The dates come off the row that is already in hand: a conversation's summary says when its
 * first and last message were sent (ADR 0027), which is exactly what {@link threadDates} writes.
 * So the common case costs no reads at all — a write per conversation whose dates disagree with
 * its own summary, and nothing for one that has been filed since ADR 0184.
 *
 * A conversation with no summary is listed, because there is nowhere else its dates could come
 * from, and that is what the bound is for.
 */
async function mendThreadDates(ctx: MirrorContext, conversations: Container[]): Promise<boolean> {
    let looked = 0;
    let dated = 0;
    let failed = false;
    for (const thread of conversations) {
        if (looked >= MENDED_PER_PASS) {
            ctx.deps.logger.info(`dated ${dated} conversation(s); more to do on the next pass`);
            return false;
        }
        const stored = readSummary(thread);
        let summary = stored;
        if (!summary) {
            looked += 1;
            const children: Container[] = [];
            for await (const child of ctx.deps.client.iterateChildren(thread.id)) {
                children.push(child);
            }
            summary = summarise(children);
        }
        const dates = threadDates(summary);
        if (!dates.sourceUpdatedAt || datedAlready(thread, dates)) {
            continue;
        }
        looked += 1;
        /*
         * **The dates alone where the summary is already stored**, and that is not an
         * optimisation: this row was read at the top of the pass, the repairs above it re-key
         * conversations as they go, and writing a `config` taken from the copy in hand would put
         * the mangled key back (`containers.update` replaces `config` wholesale). A conversation
         * with no summary is re-read for exactly that reason.
         */
        const written = stored
            ? dates
            : await ctx.deps.client.getContainer(thread.id).then(
                  (current) => ({ config: withSummary(current, summary), ...dates }),
                  () => undefined
              );
        if (!written) {
            continue;
        }
        const wrote = await ctx.deps.client.updateContainer(thread.id, written).then(
            () => true,
            (error: unknown) => {
                // A refused write — the minute's budget, most likely — is work still owed, and
                // the mark is what remembers that.
                ctx.deps.logger.warn(`could not date the conversation ${thread.id} by its mail`, error);
                return false;
            }
        );
        failed ||= !wrote;
        dated += wrote ? 1 : 0;
    }
    if (dated > 0) {
        ctx.deps.logger.info(`dated ${dated} conversation(s) by the mail in them`);
    }
    return !failed;
}

/**
 * Every link given the dates of the mail it stands for, and whether that was all of them.
 *
 * One read per target and a write per link, bounded at {@link MENDED_PER_PASS} targets so that a
 * mailbox with thousands of pointers in it is dated over a few passes rather than in one that
 * holds the account's turn for a minute.
 *
 * **Only a link with no dates is looked at**, and that is what lets the bound make progress. A
 * link that has them was given them from a message, and a message's date does not move. Counting
 * those as well — which is what this did — walked the same first two hundred targets every pass,
 * found them all dated, stopped at the bound, and never reached the undated links behind them.
 */
async function mendLinkDates(ctx: MirrorContext, links: Map<string, Container[]>): Promise<boolean> {
    let looked = 0;
    let dated = 0;
    let failed = false;
    for (const [targetId, all] of links) {
        const pointers = all.filter((link) => !link.sourceCreatedAt || !link.sourceUpdatedAt);
        if (pointers.length === 0) {
            continue;
        }
        if (looked >= MENDED_PER_PASS) {
            ctx.deps.logger.info(`dated ${dated} link(s); more to do on the next pass`);
            return false;
        }
        looked += 1;
        // A target that has gone is skipped; one that could not be read leaves the repair unfinished,
        // so the next pass dates its links rather than the mark saying they are done.
        const target = await ctx.deps.client.findContainer(targetId).catch((error: unknown) => {
            ctx.deps.logger.warn(`could not read the mail ${targetId} to date its links`, error);
            failed = true;
            return undefined;
        });
        if (!target || target.deletedAt) {
            continue;
        }
        const dates = linkDates(target);
        if (!dates.sourceCreatedAt) {
            continue;
        }
        for (const link of pointers) {
            if (datedAlready(link, dates)) {
                continue;
            }
            const wrote = await ctx.deps.client.updateContainer(link.id, dates).then(
                () => true,
                (error: unknown) => {
                    ctx.deps.logger.warn(`could not date the link ${link.id} by its mail`, error);
                    return false;
                }
            );
            failed ||= !wrote;
            dated += wrote ? 1 : 0;
        }
    }
    if (dated > 0) {
        ctx.deps.logger.info(`dated ${dated} link(s) by the mail they point at`);
    }
    return !failed;
}

/** A conversation and its mail, under the key the conversation should always have had. */
async function rekey(ctx: MirrorContext, thread: Container, key: string): Promise<Container> {
    for await (const child of ctx.deps.client.iterateChildren(thread.id)) {
        if (child.type !== "mail-message" && child.type !== "mail-draft") {
            continue;
        }
        await ctx.deps.client.updateContainer(child.id, { config: { ...configOf(child), threadKey: key } });
    }
    const current = await ctx.deps.client.getContainer(thread.id);
    return ctx.deps.client.updateContainer(thread.id, { config: { ...configOf(current), threadKey: key } });
}

/**
 * Everything in one conversation moved into another, and the emptied one removed.
 *
 * The folder the emptied conversation stood in keeps a row for the mail it held, as a link — the
 * same record ADR 0027 leaves when a reply arrives in `INBOX` for an exchange that started in
 * `Sent`. Without it, mending a split would take a folder's mail out of it.
 *
 * A message the target already holds — the same mailbox and uid, which is the only thing that
 * makes two containers the same mail — is dropped rather than moved, so a conversation cannot
 * come out of this with the same mail in it twice.
 */
async function joinConversation(
    ctx: MirrorContext,
    thread: Container,
    target: Container,
    folder: Container,
    key: string,
    links: Map<string, Container[]>
): Promise<void> {
    const held = await mailHeldBy(ctx, target);
    // Collected before anything moves: this level is being taken apart as it is read.
    const children: Container[] = [];
    for await (const child of ctx.deps.client.iterateChildren(thread.id)) {
        children.push(child);
    }

    ctx.deps.logger.info(`joining ${thread.title} into the conversation keyed ${key}`);
    const moved: Container[] = [];
    for (const child of children) {
        if (child.type === "mail-message" && held.has(`${textAt(child, "path")}:${numberAt(child, "uid")}`)) {
            await ctx.deps.client.deleteContainer(child.id);
            continue;
        }
        await ctx.deps.client.moveContainer(child.id, { parentId: target.id });
        if (child.type === "mail-message" || child.type === "mail-draft") {
            await ctx.deps.client.updateContainer(child.id, { config: { ...configOf(child), threadKey: key } });
            moved.push(child);
        }
    }

    await relink(ctx, moved, target, folder, links);

    await ctx.deps.client.deleteContainer(thread.id);
    await ctx.filer.resummarise([target.id]);
}

/** The mail a conversation already holds, by the mailbox and uid each was read from (`path:uid`). */
async function mailHeldBy(ctx: MirrorContext, target: Container): Promise<Set<string>> {
    const held = new Set<string>();
    for await (const child of ctx.deps.client.iterateChildren(target.id)) {
        if (child.type === "mail-message") {
            held.add(`${textAt(child, "path")}:${numberAt(child, "uid")}`);
        }
    }
    return held;
}

/**
 * The links of mail just moved into `target` pointed at it as their conversation, and a row in
 * `folder` for each moved mail that had none.
 */
async function relink(
    ctx: MirrorContext,
    moved: Container[],
    target: Container,
    folder: Container,
    links: Map<string, Container[]>
): Promise<void> {
    for (const message of moved) {
        for (const link of links.get(message.id) ?? []) {
            const current = await ctx.deps.client.findContainer(link.id);
            if (current) {
                await ctx.deps.client.updateContainer(link.id, {
                    config: { ...configOf(current), conversation: target.id }
                });
            }
        }
        // The folder this conversation stood in still holds the mail, and now holds it elsewhere —
        // and a row for it even when that is where the target lives, because every mail is a row
        // of its folder (FILED_VERSION). Dated by the mail, as every link is (`linkDates`).
        if ((links.get(message.id) ?? []).length === 0) {
            links.set(message.id, [await ctx.filer.rowFor(folder, message, target.id)]);
        }
    }
}
