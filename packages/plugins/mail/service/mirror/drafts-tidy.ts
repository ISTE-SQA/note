import type { Container } from "@note/protocol";
import { isFiled } from "../../src/lib/thread.js";
import { textAt } from "./config.js";
import type { MirrorContext } from "./context.js";

/**
 * The drafts folder kept to drafts: mail mirrored out of the drafts mailbox taken out again, links to
 * anything but a draft removed, and conversations standing in Drafts moved to the folder their mail
 * came from (ADR 0027, 0164).
 *
 * A module of its own because it repairs what older versions left behind, on every pass, and touches
 * nothing the drafts mailbox sync writes.
 */

/**
 * Everything in the drafts folder that is not an unsent mail, put back where it belongs.
 *
 * The folder holds drafts and links to drafts, and nothing else (ADR 0027, 0164). Three ways it
 * came to hold ordinary mail, all of them historical and none of them self-correcting:
 *
 * - Before ADR 0164 the drafts mailbox was polled like any other, so every draft was mirrored as
 *   a **received message**. `forgetMirroredDrafts` takes those out, but it runs **once** per
 *   account and a history import or a search click runs after it and files them again.
 * - A draft mirrored that way **starts a conversation**, and a conversation is homed where its
 *   first mail landed (ADR 0027) — in Drafts. The real reply that arrives tomorrow joins it, so
 *   removing the draft-message leaves the conversation standing in Drafts with live mail in it,
 *   which is what "the drafts folder still contains non-draft mails" is.
 * - And a draft mirrored as mail that joined a conversation **elsewhere** left a link here, which
 *   goes on drawing the row it points at long after the draft itself was sent.
 *
 * So this runs every pass rather than once: a repair guarded by a flag is a repair that happens
 * before the thing that undoes it. It costs one listing of a folder that holds a handful of rows,
 * and writes nothing at all when there is nothing wrong — which is the steady state.
 */
export async function tidyDrafts(ctx: MirrorContext, folder: Container, folders: Container[]): Promise<void> {
    const path = textAt(folder, "path");
    const children: Container[] = [];
    for await (const child of ctx.deps.client.iterateChildren(folder.id)) {
        children.push(child);
    }

    /** What is reachable from this folder and is a message: directly, through a link, in a thread. */
    const reachable: Container[] = [];
    const threads: Container[] = [];
    for (const child of children) {
        if (child.type === "mail-message") {
            reachable.push(child);
        } else if (child.type === "mail-thread") {
            threads.push(child);
            for await (const inThread of ctx.deps.client.iterateChildren(child.id)) {
                if (inThread.type === "mail-message") {
                    reachable.push(inThread);
                }
            }
        } else if (child.type === "link" && child.linkTo) {
            const target = await ctx.deps.client.findContainer(child.linkTo);
            if (target?.type === "mail-message" && !target.deletedAt) {
                reachable.push(target);
            }
        }
    }

    // Mail read out of the drafts mailbox is not mail. It goes, wherever in the account it was
    // filed, and the conversations it leaves behind are counted again or removed
    // (`removeMessages`) — the drafts pass then brings each one back as the draft it is.
    const mirroredDrafts = path ? reachable.filter((message) => textAt(message, "path") === path) : [];
    if (mirroredDrafts.length > 0) {
        ctx.deps.logger.info(`${path}: taking ${mirroredDrafts.length} draft(s) mirrored as mail out again`);
        await ctx.filer.removeMessages(mirroredDrafts);
    }

    // A link is this folder's record of an unsent mail filed elsewhere. One pointing at anything
    // else — a message, a container that has gone, a draft that was sent — is a row for something
    // that is not in Drafts, and only the pointer is removed: the target stays where it is.
    for (const child of children) {
        if (child.type !== "link") {
            continue;
        }
        // Only "not there" means the link is stale: an outage throws, and the pass stops before it
        // removes the link to a draft it merely could not read.
        const target = child.linkTo ? await ctx.deps.client.findContainer(child.linkTo) : undefined;
        if (target?.type === "mail-draft" && !target.deletedAt) {
            continue;
        }
        await ctx.deps.client.deleteContainer(child.id).catch((error: unknown) => {
            ctx.deps.logger.warn(`could not remove the stale link ${child.id} from Drafts`, error);
        });
    }

    for (const thread of threads) {
        await rehome(ctx, thread, folder, folders);
    }
}

/**
 * A conversation standing in the drafts folder, moved to the folder its mail actually came from.
 *
 * Where it *started*, which is the rule a conversation is homed by (ADR 0027): the mailbox the
 * oldest message still in it was read from. The link that folder already holds to one of those
 * messages is dropped on the way, or the move would put the conversation's own row beside a
 * pointer to the same exchange.
 *
 * An empty one is removed. One holding nothing but a draft is left exactly where it is: there is
 * no mail in it to say where it belongs, and somebody's unfinished answer is not something to
 * guess with.
 */
async function rehome(ctx: MirrorContext, thread: Container, from: Container, folders: Container[]): Promise<void> {
    const current = await ctx.deps.client.findContainer(thread.id);
    if (!current || current.deletedAt || current.parentId !== from.id) {
        return;
    }
    const children: Container[] = [];
    for await (const child of ctx.deps.client.iterateChildren(thread.id)) {
        children.push(child);
    }
    const messages = children.filter((child) => child.type === "mail-message");
    if (messages.length === 0) {
        if (!children.some((child) => child.type === "mail-draft")) {
            await ctx.deps.client.deleteContainer(thread.id);
        }
        return;
    }
    const oldest = messages.reduce((left, right) =>
        (Date.parse(textAt(left, "date") ?? "") || 0) <= (Date.parse(textAt(right, "date") ?? "") || 0) ? left : right
    );
    const home = folders.find(
        (candidate) => candidate.id !== from.id && textAt(candidate, "path") === textAt(oldest, "path")
    );
    if (!home) {
        ctx.deps.logger.warn(`${thread.title} is in Drafts and its mail names no folder here`);
        return;
    }
    ctx.deps.logger.info(`moving the conversation ${thread.title} out of Drafts into ${home.title}`);
    await ctx.deps.client.moveContainer(thread.id, { parentId: home.id });
    if (isFiled(current)) {
        // Its links are its rows (FILED_VERSION), in whichever folder each mail arrived in.
        return;
    }
    const own = new Set(messages.map((message) => message.id));
    for await (const child of ctx.deps.client.iterateChildren(home.id)) {
        if (child.type === "link" && child.linkTo && own.has(child.linkTo)) {
            await ctx.deps.client.deleteContainer(child.id);
        }
    }
}
