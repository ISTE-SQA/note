import { configOf, type Container } from "@note/protocol";
import type { MailProvider } from "../provider.js";
import { uidsMirroredFrom, type AccountIndex } from "./account-index.js";
import { numberAt, textAt } from "./config.js";
import type { MirrorContext } from "./context.js";
import { importPage } from "./history.js";

/**
 * The ordinary pass over one folder: what has arrived above the high-water mark, a mailbox the server
 * has rebuilt, and the gap check that goes back for mail the mark was moved over (ADR 0155).
 *
 * A module of its own because these three share the folder's uid-shaped marks — `lastUid`,
 * `uidValidity` and `gapsChecked` — and are the only code that moves them forward.
 */

/**
 * Which reading of "this folder has been checked for gaps" the mark on a folder is (see
 * {@link MailMirror.repairGaps}).
 *
 * A **version** rather than a flag, because the check is a repair and a repair has to be able to run
 * again: raising this number is how a fix reaches mailboxes that were mirrored by the version with
 * the fault in it. `true` is what the first one wrote and reads as 1.
 *
 * - **1**: gaps left by the pass that took the *newest* part of a burst and moved the mark over the
 *   rest (ADR 0155). Only ever run from a history import, so an account with the import turned off
 *   was never checked at all.
 * - **2**: the same check, run from the ordinary pass, for every account.
 */
const GAP_CHECK = 2;

/**
 * How long a folder's gap check stands before it is made again.
 *
 * **It repeats, and that is the point.** A mirror that only ever appends cannot notice a hole: both
 * ends of the folder are in order, the marks agree with each other, and the only party that knows
 * the message exists is the server. So the question has to be asked again from time to time, and
 * asking it is one `SEARCH` answering with numbers.
 *
 * A day, because the holes this catches are rare and none of them is urgent — the mail is not lost,
 * it is upstream — and because the comparison needs the account's message index, which is the one
 * expensive thing in a pass. Once a day per folder is a cost nobody will find in a graph.
 */
const GAP_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/** How far a folder has been checked for gaps. `true` is version 1; nothing is version 0. */
function gapsChecked(folder: Container): number {
    const mark = configOf(folder).gapsChecked;
    if (mark === true) {
        return 1;
    }
    return typeof mark === "number" ? mark : 0;
}

/**
 * Whether this folder is owed a gap check: it has never had one under the current reading of the
 * check, or the one it had has gone stale.
 */
function owedGapCheck(folder: Container): boolean {
    if (gapsChecked(folder) < GAP_CHECK) {
        return true;
    }
    const at = Date.parse(textAt(folder, "gapsCheckedAt") ?? "");
    return !Number.isFinite(at) || Date.now() - at >= GAP_CHECK_EVERY_MS;
}

/** How much one pass repairs before leaving the rest to the next one. Pages, as the import counts. */
const REPAIR_PAGES = 8;

/**
 * One folder's new mail filed, its marks moved on and its gap check made when one is owed; answers how
 * many messages the server says the folder holds, `undefined` for a folder with no path.
 */
export async function syncFolder(
    ctx: MirrorContext,
    provider: MailProvider,
    folder: Container,
    recent: number,
    index: () => Promise<AccountIndex>,
    account: Container
): Promise<number | undefined> {
    const path = textAt(folder, "path");
    if (!path) {
        return undefined;
    }
    const lastUid = numberAt(folder, "lastUid");
    const uidValidity = numberAt(folder, "uidValidity");
    // The cursor is only offered when both halves are known. A mark stored before this plugin
    // recorded validity cannot be trusted against a server that may have been rebuilt since, and
    // re-reading one window of a folder is the cheap side of that doubt.
    const cursor = lastUid !== undefined && uidValidity !== undefined ? { uid: lastUid, uidValidity } : undefined;
    const read = await provider.fetchRecent(path, recent, cursor);
    const messages = read.messages;

    /*
     * Uids this read asked for by name and was not answered about.
     *
     * The mark then moves to the highest uid that *did* arrive, which is above them — so the hole
     * they leave is permanent and, until this line, completely silent: nothing failed, nothing was
     * logged, and the folder reads correctly either side of it. Holding the mark back instead is
     * worse than the hole, because a message the server will never render would freeze the folder
     * for good and no mail behind it would ever arrive. So it is said out loud and left to the
     * reconcile, which is the thing that can safely go back for it.
     */
    if (read.missed && read.missed.length > 0) {
        ctx.deps.logger.warn(
            `${path}: the server did not answer for uid ${read.missed.join(", ")}; the next reconcile will go back for it`
        );
    }

    // Written even when the folder yielded nothing, so that the *next* pass has a cursor and does
    // not re-read the window every minute. This is also what repairs a folder whose server was
    // rebuilt: the validity changes, the mark is ignored once, and the new one is stored here.
    // Re-read afterwards so that the mark written at the end of this pass is merged into the
    // config that now carries the new validity, rather than over the top of it.
    let current = folder;
    if (read.uidValidity !== uidValidity) {
        // A rebuilt mailbox invalidates every uid-shaped fact this folder carries, not only the
        // high-water mark: the import's floor points into a numbering that no longer exists, the
        // "nothing older here" mark was a statement about different mail, and the flag modseq
        // belongs to a mailbox that has gone. All three are dropped here, in the one place that
        // detects a rebuild, so nothing downstream has to detect it a second time.
        //
        // The high-water mark too. It used to be left for the end of this pass to overwrite, which
        // only happens when the pass files something: a mailbox rebuilt *empty* — a restarted
        // GreenMail, a server restored before its mail — kept the old mark under the new validity,
        // and every message below it in the new numbering was never read.
        current = await renumber(ctx, folder, read.uidValidity);
    }

    if (owedGapCheck(current)) {
        // Before anything is filed: the window this pass is about to take is the *top* of the
        // folder, and the hole is below it. One listing of uids per folder, once ever.
        // A folder with no validity recorded is a **first visit**, not a rebuilt mailbox — the
        // same distinction `importFolder` makes, and the difference between settling this on the
        // first pass and writing the mark on the second one of every account ever created.
        const rebuilt = uidValidity !== undefined && read.uidValidity !== uidValidity;
        await repairGaps(ctx, provider, account, current, path, rebuilt, index).catch((error: unknown) => {
            // A folder that will not answer is a folder checked on the next pass; it must not
            // be what stops new mail arriving.
            ctx.deps.logger.warn(`could not check ${path} for skipped mail`, error);
        });
        current = await ctx.deps.client.getContainer(folder.id);
    }

    if (messages.length === 0) {
        return read.exists;
    }

    // Where the mark starts from — and **zero when the validity changed**, because the uids in
    // hand are from a mailbox that began counting again. Comparing them against the old mark
    // would leave it stuck above every uid the server now has, so the folder would re-read its
    // whole window on every pass for ever and never advance.
    const baseline = read.uidValidity === uidValidity ? (lastUid ?? 0) : 0;
    // The one place the account's index is needed, and the reason it is a thunk: a folder with
    // nothing new asks for nothing, which on an imported mailbox is the difference between
    // listing forty thousand containers a minute and listing none.
    const known = await index();
    const highest = Math.max(baseline, await ctx.filer.storeUntilRefused(folder, messages, path, account, known));

    if (highest > baseline) {
        await ctx.deps.client.updateContainer(current.id, {
            config: { ...configOf(current), lastUid: highest }
        });
    }
    return read.exists;
}

/**
 * The folder's uid-shaped marks dropped and `uidValidity` stored in their place, for a mailbox the
 * server has rebuilt; answers the folder as it now reads.
 */
async function renumber(ctx: MirrorContext, folder: Container, uidValidity: number): Promise<Container> {
    const kept = { ...configOf(folder) };
    for (const key of ["lastUid", "oldestUid", "historyComplete", "gapsChecked", "flagModseq", "flagDigest"]) {
        delete kept[key];
    }
    await ctx.deps.client.updateContainer(folder.id, {
        config: { ...kept, uidValidity }
    });
    return await ctx.deps.client.getContainer(folder.id);
}

/**
 * Mail the folder should hold and does not, fetched once (ADR 0155).
 *
 * The set is exactly: uids the server has, **at or below the high-water mark** (above it is the
 * forward pass's window, which is arriving anyway), **above the oldest mail already here** (below
 * it is the history import's walk), and with no container. What that catches is a mail the mark
 * was moved over without it being stored — which the pass that took the *newest* part of a burst
 * did by design before ADR 0155, and which nothing since has ever gone back for. It is invisible
 * from inside the product: the folder is in order either side of the hole, and only the server
 * knows there is one.
 *
 * **Run from the ordinary pass, not from a history import.** It used to be part of `importFolder`,
 * which means it never happened at all for an account with the import turned off, and happened at
 * most once for everybody else — so a repair shipped after the fact reached nobody. It is a
 * statement about the forward pass's window and it belongs beside it.
 *
 * Bounded at {@link REPAIR_PAGES} pages a pass and resumable: the mark is written only when the
 * whole set has been walked, so a mailbox with a thousand holes in it is mended over several
 * minutes rather than in one pass that blocks every other folder behind it.
 */
async function repairGaps(
    ctx: MirrorContext,
    provider: MailProvider,
    account: Container,
    folder: Container,
    path: string,
    rebuilt: boolean,
    index: () => Promise<AccountIndex>
): Promise<void> {
    const mark = numberAt(folder, "lastUid");
    // A rebuilt mailbox's mark is about uids that no longer exist; the forward pass reads its
    // window again, and there is nothing to compare against. The mark is not written either: the
    // validity change has just dropped it, and the check is owed again once the new one exists.
    if (rebuilt) {
        return;
    }
    // Nothing has ever been read out of this folder, so there is no window anything could have
    // been skipped in — and settling it here is what keeps a pass that found nothing silent.
    if (mark === undefined) {
        await markGapsChecked(ctx, folder);
        return;
    }
    const known = await index();
    const have = new Set(uidsMirroredFrom(await known.messages(), path));
    if (have.size === 0) {
        // Nothing mirrored out of this folder, so there is no window to have skipped anything in.
        await markGapsChecked(ctx, folder);
        return;
    }
    const floor = Math.min(...have);
    const listing = await provider.listUids(path);
    if (listing.uidValidity !== numberAt(folder, "uidValidity")) {
        return;
    }
    const missing = listing.uids.filter((uid) => uid > floor && uid <= mark && !have.has(uid));
    if (missing.length === 0) {
        await markGapsChecked(ctx, folder);
        return;
    }

    ctx.deps.logger.info(`${path}: ${missing.length} mail(s) the folder should hold and does not`);
    let stored = 0;
    const take = missing.slice(0, REPAIR_PAGES * importPage);
    for (let start = 0; start < take.length; start += importPage) {
        const messages = await provider.fetchUids(path, take.slice(start, start + importPage));
        // Skipped rather than retried for ever: one malformed mail from 2014 must not be
        // what stops the folder ever being marked checked.
        stored += await ctx.filer.storeEach(folder, messages, path, account, known);
    }
    ctx.deps.logger.info(`${path}: filled ${stored} of ${take.length}`);
    if (take.length === missing.length) {
        await markGapsChecked(ctx, folder);
    }
}

/** This folder has been looked at, under this reading of the check and at this moment. */
async function markGapsChecked(ctx: MirrorContext, folder: Container): Promise<void> {
    const current = await ctx.deps.client.getContainer(folder.id);
    await ctx.deps.client.updateContainer(current.id, {
        config: { ...configOf(current), gapsChecked: GAP_CHECK, gapsCheckedAt: new Date().toISOString() }
    });
}
