import { configOf, type Container } from "@note/protocol";
import { previewOf } from "../../src/lib/preview.js";
import type { MailMessage, MailProvider } from "../provider.js";
import type { AccountIndex } from "./account-index.js";
import { BODY_DECODED } from "./filing.js";
import { numberAt, textAt } from "./config.js";
import type { MirrorContext } from "./context.js";

/**
 * Plain-text mail stored under an older decoding, fetched from the server again and rewritten
 * ({@link BODY_DECODED}).
 *
 * A module of its own because it is a repair with its own bound and its own mark on the account, run
 * after the pass's own mail and never in its way.
 */

/** And the account's mark that none of its plain-text mail is left under an older reading. */
const MENDED_BODIES = 1;

/**
 * How many mails one pass fetches again for {@link MailMirror.mendBodies}. Whole sources from the mail
 * server, so fewer than a repair that only writes to the platform, and the pass's own mail goes first.
 */
const REDECODED_PER_PASS = 100;

/** Whether a stored mail is plain text decoded under an older {@link BODY_DECODED}, in a known conversation. */
function owesRedecode(message: Container, conversations: ReadonlySet<string>): boolean {
    return Boolean(
        message.parentId &&
        conversations.has(message.parentId) &&
        !message.deletedAt &&
        !textAt(message, "htmlBlobId") &&
        (numberAt(message, "bodyDecoded") ?? 0) < BODY_DECODED
    );
}

/** Mail by the mailbox it was read from, `""` for one with none recorded, each group in the order given. */
function groupByStoredPath(messages: Container[]): Map<string, Container[]> {
    const byPath = new Map<string, Container[]>();
    for (const message of messages) {
        const path = textAt(message, "path") ?? "";
        byPath.set(path, [...(byPath.get(path) ?? []), message]);
    }
    return byPath;
}

/**
 * Plain-text mail stored under an older decoding ({@link BODY_DECODED}), fetched from the server
 * again and written as it now decodes.
 *
 * Only mail without HTML: a body that had HTML was converted from the HTML, and its plain part was
 * never read. Which of the rest is actually damaged cannot be told from what is stored — a quoted
 * line that swallowed the unquoted line after it leaves no mark — so each is fetched once and its
 * text replaced. A replace writes only what differs, so a mail that was intact costs one fetch and
 * no change.
 *
 * Bounded at {@link REDECODED_PER_PASS} a pass. A mail the server no longer has at that uid is
 * marked done: there is nothing left to decode, and the next move of it is a new mirror of it.
 */
export async function mendBodies(
    ctx: MirrorContext,
    accountId: string,
    provider: MailProvider,
    index: () => Promise<AccountIndex>
): Promise<void> {
    const account = await ctx.deps.client.getContainer(accountId);
    if ((numberAt(account, "bodiesMended") ?? 0) >= MENDED_BODIES) {
        return;
    }
    // Walked, not taken from the `path:uid` index: two mails can share a key there (a mailbox that
    // renumbered), and the one it drops would never be looked at while the account was marked done.
    const { conversations } = await index();
    const owed = await owingRedecode(ctx, conversations);
    const batch = owed.slice(0, REDECODED_PER_PASS);
    const byPath = groupByStoredPath(batch);
    const upstreamPaths = new Set((await provider.listFolders()).map((folder) => folder.path));
    const threads = new Set<string>();
    let unfinished = false;
    for (const [path, group] of byPath) {
        let fetched: MailMessage[] = [];
        if (upstreamPaths.has(path)) {
            try {
                fetched = await provider.fetchUids(
                    path,
                    group.map((message) => numberAt(message, "uid") ?? 0)
                );
            } catch (error) {
                // Asked again next pass: a folder that answered its listing and not this is a
                // server having a moment, not a mail that has gone.
                ctx.deps.logger.warn(`could not fetch the plain-text mail in ${path} again`, error);
                unfinished = true;
                continue;
            }
        }
        const byUid = new Map(fetched.map((message) => [message.uid, message]));
        for (const message of group) {
            await redecode(ctx, message, byUid, threads);
        }
    }
    // A conversation's row carries its latest message's preview.
    await ctx.filer.resummarise(threads);
    ctx.deps.logger.info(
        `fetched ${batch.length} plain-text mail(s) of ${account.title} again; ${owed.length - batch.length} to go`
    );
    if (!unfinished && owed.length <= batch.length) {
        const latest = await ctx.deps.client.getContainer(accountId);
        await ctx.deps.client.updateContainer(latest.id, {
            config: { ...configOf(latest), bodiesMended: MENDED_BODIES }
        });
    }
}

/** Every stored mail of these conversations that {@link owesRedecode}, in the platform's order. */
async function owingRedecode(ctx: MirrorContext, conversations: ReadonlySet<string>): Promise<Container[]> {
    const owed: Container[] = [];
    for await (const message of ctx.deps.client.iterateByType("mail-message", { limit: 500 })) {
        if (owesRedecode(message, conversations)) {
            owed.push(message);
        }
    }
    return owed;
}

/**
 * One plain-text mail of {@link mendBodies}: its text rewritten from the server's copy when that
 * is still the same mail, its preview kept current, and the message marked decoded either way.
 */
async function redecode(
    ctx: MirrorContext,
    message: Container,
    byUid: Map<number, MailMessage>,
    threads: Set<string>
): Promise<void> {
    const upstream = byUid.get(numberAt(message, "uid") ?? 0);
    const same = upstream && upstream.messageId === textAt(message, "messageId") && !upstream.html;
    const preview = same ? previewOf(upstream.markdown) : undefined;
    if (same) {
        await ctx.deps.client.writeContent(message.id, upstream.markdown, "replace");
    }
    // Read again: the flag pass above may have written this message a moment ago, and
    // `config` is replaced whole.
    const current = await ctx.deps.client.getContainer(message.id);
    const moved = preview !== undefined && preview !== textAt(current, "preview");
    await ctx.deps.client.updateContainer(current.id, {
        config: { ...configOf(current), ...(moved ? { preview } : {}), bodyDecoded: BODY_DECODED }
    });
    if (moved && current.parentId) {
        threads.add(current.parentId);
    }
}
