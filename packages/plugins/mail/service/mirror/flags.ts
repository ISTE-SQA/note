import { configOf, type Container } from "@note/protocol";
import type { MailProvider } from "../provider.js";
import { uidKey, type AccountIndex } from "./account-index.js";
import { numberAt, textAt } from "./config.js";
import type { MirrorContext } from "./context.js";

/**
 * Read state, inbound: the server's flags read back onto the mail already mirrored, one bounded
 * `FETCH ... (FLAGS)` per folder per pass, and the marks on the folder that let a quiet mailbox cost
 * nothing (ADR 0027).
 *
 * A module of its own because it is the one part of a pass that goes back over mail already here,
 * with its own window, its own digest and its own marks.
 */

/**
 * How many uids one flag check asks about on a server with no `CONDSTORE` (ADR 0027).
 *
 * Not "how much mail is watched": with `CONDSTORE` — which is what nearly every server answers with —
 * the whole mailbox is watched for the cost of one empty response. This is the fallback's bound, and
 * two hundred is about four screens of a mailbox: what somebody might plausibly go and read on their
 * phone between two passes. Mail older than that has settled.
 */
const flagWindow = 200;

/**
 * A fingerprint of one window of read state.
 *
 * FNV-1a over `uid:0|1` pairs in uid order — not cryptography, and it does not need to be: what it
 * guards is whether to spend a listing, and the cost of a collision is one pass that fails to notice
 * a flag until the next thing changes. Empty for an empty answer, which is what a `CONDSTORE` server
 * gives and which must not be confused with "everything is unread".
 */
function digestOf(seen: Map<number, boolean>): string {
    if (seen.size === 0) {
        return "";
    }
    let hash = 0x811c9dc5;
    for (const uid of [...seen.keys()].sort((left, right) => left - right)) {
        for (const code of `${uid}:${seen.get(uid) ? 1 : 0},`) {
            hash = Math.imul(hash ^ code.charCodeAt(0), 0x01000193) >>> 0;
        }
    }
    return `${seen.size}:${hash.toString(16)}`;
}

/** The uids whose read state a pass asks about: up to {@link flagWindow} of them at or below `lastUid`, ascending. */
function flagWindowBelow(lastUid: number): number[] {
    // The window, as numbers: uids at or below the mark, newest first, and no container
    // listed to build it. A server with CONDSTORE ignores the list beyond using it as a
    // filter, so this is only really a bound on the servers that need one.
    const window: number[] = [];
    for (let uid = lastUid; uid > 0 && window.length < flagWindow; uid -= 1) {
        window.push(uid);
    }
    window.reverse();
    return window;
}

/**
 * Read state, inbound (ADR 0027).
 *
 * `markSeen` pushes ours up; this is the other direction, and without it a mail read in
 * Thunderbird stayed bold here for ever — the pass never revisits what is below the high-water
 * mark, so nothing ever asked the question again.
 *
 * The answer is one `FETCH ... (FLAGS)` per folder per pass, and how much it costs is the
 * server's choice rather than ours:
 *
 * - **With `CONDSTORE`** (RFC 7162, which every server worth mirroring has), `changedSince` the
 *   modseq stored on the folder answers with *only* what has moved. On a quiet mailbox that is an
 *   empty answer whatever the mailbox's size, and no container is listed at all.
 * - **Without it**, the newest {@link flagWindow} uids are asked about directly. That is the
 *   bound: an imported history of forty thousand mails is not re-checked every minute, and mail
 *   old enough to be outside the window is mail whose read state has settled.
 */
export async function syncFlags(
    ctx: MirrorContext,
    provider: MailProvider,
    folders: Container[],
    index: () => Promise<AccountIndex>
): Promise<void> {
    for (const folder of folders) {
        const path = textAt(folder, "path");
        if (!path) {
            continue;
        }
        const current = await ctx.deps.client.getContainer(folder.id);
        const uidValidity = numberAt(current, "uidValidity");
        const storedModseq = textAt(current, "flagModseq");
        const lastUid = numberAt(current, "lastUid") ?? 0;
        if (lastUid === 0) {
            // Nothing has been mirrored out of this folder, so there is no read state to reconcile.
            continue;
        }

        let read;
        try {
            read = await provider.fetchFlags(path, flagWindowBelow(lastUid), storedModseq);
        } catch (error) {
            // A folder that will not answer about its flags is one folder's worth of stale bold,
            // not a failed pass.
            ctx.deps.logger.warn(`could not read the flags of ${path}`, error);
            continue;
        }

        // A mailbox that has been rebuilt has uids and a modseq that mean nothing any more. The
        // mark is dropped and re-learned; `syncFolder` has already done the same for its own.
        const usable = uidValidity === undefined || read.uidValidity === uidValidity;
        /**
         * What the answer *was* last time, in sixteen characters (ADR 0027).
         *
         * The `CONDSTORE` path answers with nothing when nothing has changed, and needs none of
         * this. A server without it answers with the whole window every pass, and comparing that
         * against the containers would mean listing them — which is exactly the cost the lazy
         * index removed. So the window is hashed, and a pass whose hash matches the stored one
         * knows that nothing has moved without looking at a single container — which holds because
         * the one other writer of `seen`, a read here, drops the stored hash (`reading.ts`).
         */
        const digest = digestOf(read.seen);
        const changed = digest !== textAt(current, "flagDigest");
        if (read.seen.size > 0 && usable && changed) {
            await applySeen(ctx, path, read.seen, index);
        }

        if (!usable) {
            continue;
        }
        const marks = {
            ...(read.modseq ? { flagModseq: read.modseq } : {}),
            ...(digest ? { flagDigest: digest } : {})
        };
        const stale = Object.entries(marks).some(([key, value]) => configOf(current)[key] !== value);
        if (stale) {
            // One write for both marks, and only when one of them has moved: this is a container
            // the service listens to, and a write per pass is a mirror triggering itself.
            await ctx.deps.client.updateContainer(current.id, { config: { ...configOf(current), ...marks } });
        }
    }
}

/**
 * The server's read state written onto each mirrored mail of `path` whose own differs, and the
 * conversations they are in counted again.
 */
async function applySeen(
    ctx: MirrorContext,
    path: string,
    seenByUid: Map<number, boolean>,
    index: () => Promise<AccountIndex>
): Promise<void> {
    const known = await (await index()).messages();
    /** The conversations whose rows have moved, so each is counted again once. */
    const touched = new Set<string>();
    for (const [uid, seen] of seenByUid) {
        const message = known.get(uidKey(path, uid));
        if (!message) {
            continue;
        }
        if (configOf(message).seen === seen) {
            continue;
        }
        // Both directions. A mail marked unread again in another client is unread here,
        // which is the half a "mark it read here too" implementation quietly leaves out.
        const written = await writeSeen(ctx, message, seen);
        if (written?.parentId) {
            touched.add(written.parentId);
        }
    }
    await ctx.filer.resummarise(touched);
}

/**
 * `seen` written onto one mail as it stands **now**, not as the index listed it; answers the mail, or
 * nothing when it is gone or already says `seen`.
 *
 * The index was listed earlier in the pass, and writing its whole config back would undo whatever
 * reached the mail since — remote images loaded, a field another writer set. Read again first, so
 * only `seen` changes. A read here, which is the other writer of `seen`, cannot land in between: it
 * writes under the account's lock (`reading.ts`), which this pass holds.
 */
async function writeSeen(ctx: MirrorContext, message: Container, seen: boolean): Promise<Container | undefined> {
    const current = await ctx.deps.client.findContainer(message.id);
    if (!current || current.deletedAt || configOf(current).seen === seen) {
        return undefined;
    }
    await ctx.deps.client.updateContainer(current.id, { config: { ...configOf(current), seen } });
    return current;
}
