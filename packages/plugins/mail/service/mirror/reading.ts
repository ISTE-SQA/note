import { configOf, type Container } from "@note/protocol";
import { numberAt, textAt } from "./config.js";
import { providerFor } from "./connection.js";
import type { MirrorContext } from "./context.js";
import { groupByUpstreamPath } from "./moves.js";

/**
 * "I have read this", outbound: `\Seen` stored on the server, then `seen` written on our copy and the
 * conversations counted again — the write half under the account's lock (ADR 0027).
 *
 * A module of its own because it is the one write to a mail's read state that does not come from a
 * pass, and the two have to be kept from crossing.
 */

/**
 * Marks `messages` read on the server and then here; answers how many were.
 *
 * **The store is outside the lock and the write is inside it.** The store is the slow half — a
 * connection, a login, a `UID STORE` — and the pass it would wait for does not mind it. The write is
 * the half a pass races: `syncFlags` reads `FLAGS` at one moment and writes what it read a listing
 * later, so a pass that read a mail unread just before the store would write `seen: false` straight
 * back over this `seen: true`, and recount the conversation from children read before it. Inside the
 * lock the write lands wholly before a pass (whose `FETCH` then sees the store) or wholly after one
 * (and wins). A mail marked unread on another device is still read back by the next pass, because
 * the lock orders writers and does not filter what a pass reads.
 *
 * Each mail is read again before it is written, so the write changes `seen` on the config as it is
 * now rather than restoring a listing from before the store. And the folders' flag digests are
 * dropped, because a digest says what the server answered last time and is trusted to mean the
 * mail here agrees with it — which a read here has just made untrue (see {@link forgetFlagDigests}).
 *
 * Upstream first, and the local write only for the mail the server was told about: a mail we call
 * read and the server still calls new is the one state nothing will ever correct.
 */
export async function markReadUpstream(
    ctx: MirrorContext,
    accountId: string,
    messages: Container[],
    fallbackPath: string | undefined
): Promise<number> {
    const byPath = groupByUpstreamPath(messages, fallbackPath);
    if (byPath.size === 0) {
        throw new Error("That folder has no upstream path");
    }
    const reached = await providerFor(ctx.deps, accountId);
    if (!reached) {
        throw new Error("This account is not configured");
    }
    try {
        for (const [path, group] of byPath) {
            await reached.provider.markSeen(
                path,
                group.map((message) => numberAt(message, "uid") ?? 0)
            );
        }
    } finally {
        await reached.provider.close();
    }
    const upstream = [...byPath.values()].flat();
    await ctx.exclusive(accountId, async () => {
        await recordRead(ctx, upstream);
        await forgetFlagDigests(ctx, accountId, new Set(byPath.keys()));
    });
    ctx.deps.logger.info(`marked ${upstream.length} message(s) read in ${[...byPath.keys()].join(", ")}`);
    return upstream.length;
}

/**
 * `seen: true` on each of `messages` as it stands now, skipping one gone or already read, and every
 * conversation they are in counted again (ADR 0027) — a folder listing reads `summary.unread` rather
 * than counting, so a conversation whose last unread mail was just read would otherwise stay bold.
 */
async function recordRead(ctx: MirrorContext, messages: Container[]): Promise<void> {
    const touched = new Set<string>();
    for (const message of messages) {
        const current = await ctx.deps.client.findContainer(message.id);
        if (!current || current.deletedAt) {
            continue;
        }
        if (current.parentId) {
            touched.add(current.parentId);
        }
        if (configOf(current).seen !== true) {
            await ctx.deps.client.updateContainer(current.id, { config: { ...configOf(current), seen: true } });
        }
    }
    await ctx.filer.resummarise(touched);
}

/**
 * `flagDigest` dropped from every folder of the account mirrored from one of `paths` (ADR 0027).
 *
 * `syncFlags` skips a folder whose answer hashes the same as last time, on the reasoning that nothing
 * has moved. A read here moves the mail without moving that hash: read here and marked unread again
 * on the phone before the next pass, the server answers exactly what it answered before, the pass
 * skips it, and the mail stays read here for good — with `CONDSTORE` nothing ever reports it again.
 * Without the digest the next answer is applied, which costs that pass one listing.
 */
async function forgetFlagDigests(ctx: MirrorContext, accountId: string, paths: Set<string>): Promise<void> {
    const marked: Container[] = [];
    for await (const child of ctx.deps.client.iterateChildren(accountId)) {
        if (child.type === "mail-folder" && paths.has(textAt(child, "path") ?? "") && textAt(child, "flagDigest")) {
            marked.push(child);
        }
    }
    for (const folder of marked) {
        const rest = { ...configOf(folder) };
        delete rest.flagDigest;
        await ctx.deps.client.updateContainer(folder.id, { config: rest });
    }
}
