import { configOf, type Container } from "@note/protocol";
import { randomUUID } from "node:crypto";
import type { SavedDraft } from "../mirror.js";
import type { MailMessage, MailProvider } from "../provider.js";
import { pathOfKey, type AccountIndex } from "./account-index.js";
import { stringsAt, textAt } from "./config.js";
import { providerFor } from "./connection.js";
import type { MirrorContext } from "./context.js";
import { threadKeyOf } from "./filing.js";

/**
 * The server's drafts mailbox, kept in both directions (ADR 0164): a draft saved in another client
 * becomes a `mail-draft` here, and a draft written here is saved into the mailbox — and removed from
 * it when it is sent or thrown away.
 *
 * A module of its own because a draft is identified by its `Message-ID` rather than its uid, and
 * everything here — reading the mailbox, saving into it, removing from it — follows from that.
 */

/**
 * The most drafts one pass reads from the server's drafts mailbox. A mailbox of drafts is small; this
 * is the bound for one that is not, and past it nothing is taken to be gone (see `syncDrafts`).
 */
const draftWindow = 500;

/** Where a draft lives on the server, when it does: its `Message-ID`, the mailbox, and the current uid. */
interface UpstreamDraft {
    messageId: string;
    path: string;
    uid: number | undefined;
}

function upstreamOf(draft: Container): UpstreamDraft | undefined {
    const messageId = textAt(draft, "messageId");
    const upstream = configOf(draft).upstream as { path?: unknown; uid?: unknown } | null | undefined;
    if (!messageId || !upstream || typeof upstream.path !== "string") {
        return undefined;
    }
    return { messageId, path: upstream.path, uid: typeof upstream.uid === "number" ? upstream.uid : undefined };
}

/** The fields `src/lib/draft.ts` reads, from a mail the server holds as a draft. */
function draftFieldsOf(message: MailMessage, path: string): Record<string, unknown> {
    return {
        mode: message.inReplyTo ? "reply" : "new",
        to: message.to.map((address) => address.address),
        cc: message.cc.map((address) => address.address),
        subject: message.subject,
        inReplyTo: message.inReplyTo ?? "",
        references: message.references,
        draft: true,
        messageId: message.messageId,
        upstream: { path, uid: message.uid }
    };
}

/** The right-hand side of the account's address, for a `Message-ID` minted here. */
function domainOf(address: string): string {
    return address.split("@")[1]?.trim() || "note.local";
}

/** The uid of every draft here that this side last saw at `path`. */
function upstreamUidsAt(drafts: Map<string, Container>, path: string): Set<number> {
    const known = new Set<number>();
    for (const draft of drafts.values()) {
        const upstream = upstreamOf(draft);
        if (upstream?.path === path && upstream.uid !== undefined) {
            known.add(upstream.uid);
        }
    }
    return known;
}

/** The newest copy of each draft by `Message-ID`; a copy with none is left out. */
function newestByMessageId(messages: MailMessage[]): Map<string, MailMessage> {
    // The newest copy of each: a draft saved twice between two passes briefly has two.
    const newest = new Map<string, MailMessage>();
    for (const message of messages) {
        const previous = newest.get(message.messageId);
        if (message.messageId && (!previous || message.uid > previous.uid)) {
            newest.set(message.messageId, message);
        }
    }
    return newest;
}

/**
 * The server's drafts mailbox, in both directions (ADR 0164).
 *
 * A draft saved in another client is a message in this mailbox, and mirroring it as mail made it a
 * received message nobody could edit or send. It becomes a `mail-draft` here instead — in the
 * conversation it answers when that is mirrored, in this folder when it starts one — and drafts
 * written here are saved into the same mailbox by {@link saveDraftUpstream}, so the two are one set.
 *
 * **A draft is its `Message-ID`, not its uid.** IMAP cannot change a message, so every client saves
 * a draft by appending a new copy and removing the old one: the uid changes on every save and the
 * `Message-ID` stays. A copy under a uid this side does not know is somebody's newer save of a draft
 * already here, or a new draft; a draft whose uid and `Message-ID` have both left the mailbox was sent
 * or thrown away elsewhere, and goes here too.
 *
 * **The newer save wins, silently** (mirrors are last-write-wins). A save made here records its uid
 * under the account's lock, so a pass never reads this side's own save back as somebody else's.
 */
export async function syncDrafts(
    ctx: MirrorContext,
    provider: MailProvider,
    folder: Container,
    index: () => Promise<AccountIndex>
): Promise<number | undefined> {
    const path = textAt(folder, "path");
    if (!path) {
        return undefined;
    }
    await forgetMirroredDrafts(ctx, folder, path, index);

    const listing = await provider.listUids(path);
    const present = new Set(listing.uids);
    const local = await localDrafts(ctx, folder);
    const known = upstreamUidsAt(local, path);
    const unknown = listing.uids.filter((uid) => !known.has(uid));
    const newest = newestByMessageId(await provider.fetchUids(path, unknown.slice(-draftWindow)));

    for (const message of newest.values()) {
        const existing = local.get(message.messageId);
        try {
            if (!existing) {
                local.set(message.messageId, await createDraft(ctx, folder, message, path, index));
                continue;
            }
            const upstream = upstreamOf(existing);
            // This side's own save, still there and newer than the copy in hand: that copy is the one
            // the save is removing, not an edit made somewhere else.
            if (
                upstream?.path === path &&
                upstream.uid !== undefined &&
                present.has(upstream.uid) &&
                upstream.uid > message.uid
            ) {
                continue;
            }
            await updateDraft(ctx, existing, message, path);
        } catch (error) {
            ctx.deps.logger.warn(`could not mirror the draft ${path}:${message.uid}`, error);
        }
    }

    // Past the window, a draft not read this pass may only not have been reached, and nothing is
    // taken to be gone on the strength of a partial reading.
    if (unknown.length <= draftWindow) {
        await dropVanishedDrafts(ctx, local, path, present, newest);
    }
    return listing.uids.length;
}

/**
 * Each draft here last seen at `path` that is neither in `newest` nor still listed under its uid:
 * its upstream forgotten, then the draft deleted.
 */
async function dropVanishedDrafts(
    ctx: MirrorContext,
    local: Map<string, Container>,
    path: string,
    present: Set<number>,
    newest: Map<string, MailMessage>
): Promise<void> {
    for (const draft of local.values()) {
        const upstream = upstreamOf(draft);
        if (!upstream || upstream.path !== path || newest.has(upstream.messageId)) {
            continue;
        }
        if (upstream.uid !== undefined && present.has(upstream.uid)) {
            continue;
        }
        // Forgotten before it is removed, so that the deletion does not ask the server to take
        // out a draft it has just said is not there.
        await ctx.deps.client.updateContainer(draft.id, { config: { ...configOf(draft), upstream: null } });
        await ctx.deps.client.deleteContainer(draft.id);
    }
}

/** Every draft the drafts folder lists — its own, and the ones it links to — by `Message-ID`. */
async function localDrafts(ctx: MirrorContext, folder: Container): Promise<Map<string, Container>> {
    const children: Container[] = [];
    for await (const child of ctx.deps.client.iterateChildren(folder.id)) {
        children.push(child);
    }
    const found = new Map<string, Container>();
    for (const child of children) {
        const draft = child.type === "link" && child.linkTo ? await ctx.deps.client.findContainer(child.linkTo) : child;
        if (child.type === "link" && draft?.deletedAt) {
            // A link to a draft that was sent or thrown away. The platform trashes these with the
            // draft, and until the tree's settle stopped restoring them a second later every one
            // stayed behind in Drafts — so they are swept here, where the targets are read anyway.
            await ctx.deps.client.deleteContainer(child.id).catch((error: unknown) => {
                ctx.deps.logger.warn(`could not remove the link ${child.id} to a deleted draft`, error);
            });
            continue;
        }
        const messageId = draft?.type === "mail-draft" && !draft.deletedAt ? textAt(draft, "messageId") : undefined;
        if (draft && messageId) {
            found.set(messageId, draft);
        }
    }
    return found;
}

/** A draft the server has and this side does not: filed where a reply written here would be. */
async function createDraft(
    ctx: MirrorContext,
    folder: Container,
    message: MailMessage,
    path: string,
    index: () => Promise<AccountIndex>
): Promise<Container> {
    const answers = message.inReplyTo !== undefined || message.references.length > 0;
    const indexed = answers ? (await index()).threads.get(threadKeyOf(message)) : undefined;
    // The index is built once a pass, and a conversation in it may have gone since: the pass that
    // turns drafts mirrored as mail into drafts deletes the threads it empties, and those are
    // exactly the conversations these drafts answer. Creating inside one is a 409.
    const live = indexed ? await ctx.deps.client.findContainer(indexed.id) : undefined;
    const thread = live && !live.deletedAt ? indexed : undefined;
    const draft = await ctx.deps.client.createContainer({
        type: "mail-draft",
        parentId: thread?.id ?? folder.id,
        title: message.subject || "Draft",
        config: { ...draftFieldsOf(message, path), answering: null, attachmentIds: [] }
    });
    await ctx.deps.client.writeContent(draft.id, message.markdown, "replace");
    if (thread) {
        // Linked now rather than when the event arrives: the next pass finds drafts through the
        // folder's links, and one it cannot find is one it would create a second time.
        await ctx.drafts.follow({ containerId: draft.id, change: "created" });
    }
    return draftAttachments(ctx, draft, message);
}

/** Somebody's newer save of a draft that is already here. Theirs is the newer, so theirs is kept. */
async function updateDraft(
    ctx: MirrorContext,
    draft: Container,
    message: MailMessage,
    path: string
): Promise<Container> {
    const current = await ctx.deps.client.getContainer(draft.id);
    const updated = await ctx.deps.client.updateContainer(draft.id, {
        title: message.subject || "Draft",
        config: { ...configOf(current), ...draftFieldsOf(message, path) }
    });
    await ctx.deps.client.writeContent(draft.id, message.markdown, "replace");
    return draftAttachments(ctx, updated, message);
}

/** A draft's attachments, as files under it and in the list the composer sends with it. */
async function draftAttachments(ctx: MirrorContext, draft: Container, message: MailMessage): Promise<Container> {
    if (message.attachments.length === 0) {
        return draft;
    }
    await ctx.filer.storeAttachments(draft, message);
    const files: string[] = [];
    for await (const child of ctx.deps.client.iterateChildren(draft.id)) {
        if (child.type === "file") {
            files.push(child.id);
        }
    }
    const current = await ctx.deps.client.getContainer(draft.id);
    return ctx.deps.client.updateContainer(draft.id, { config: { ...configOf(current), attachmentIds: files } });
}

/**
 * Drafts an earlier version mirrored as received mail, taken out once (ADR 0164). The same pass then
 * reads the mailbox again and brings each one back as the draft it is.
 *
 * The folder's read marks go with them, so the flag pass stops asking about mail that is no longer
 * mirrored as mail.
 */
async function forgetMirroredDrafts(
    ctx: MirrorContext,
    folder: Container,
    path: string,
    index: () => Promise<AccountIndex>
): Promise<void> {
    const current = await ctx.deps.client.getContainer(folder.id);
    if (configOf(current).draftsAsDrafts === true) {
        return;
    }
    const mirrored = [...(await (await index()).messages()).entries()]
        .filter(([key]) => pathOfKey(key) === path)
        .map(([, message]) => message);
    if (mirrored.length > 0) {
        ctx.deps.logger.info(`${path}: ${mirrored.length} draft(s) were mirrored as mail; mirroring them as drafts`);
        await ctx.filer.removeMessages(mirrored);
    }
    const kept = { ...configOf(current) };
    for (const key of ["lastUid", "flagModseq", "flagDigest", "oldestUid", "historyComplete", "gapsChecked"]) {
        delete kept[key];
    }
    await ctx.deps.client.updateContainer(current.id, { config: { ...kept, draftsAsDrafts: true } });
}

/**
 * A draft written here, saved into the server's drafts mailbox (ADR 0164) — what makes it the same
 * draft in every other client.
 *
 * `markdown` is the composer's: the body is the draft's CRDT, which this service does not hold and
 * the browser that has just typed it does. The headers are read here, from the container.
 *
 * Under the account's lock, with the uid recorded before the lock is let go, so a pass can never read
 * this save back as an edit from somewhere else. Nothing happens for an account whose server has no
 * drafts mailbox: creating a mailbox on somebody's server is not a side effect of typing.
 */
export async function saveDraftUpstream(
    ctx: MirrorContext,
    accountId: string,
    draftId: string,
    markdown: string,
    fromName = ""
): Promise<SavedDraft> {
    return ctx.exclusive(accountId, async () => {
        const folder = await ctx.drafts.upstreamFolder(accountId);
        const draft = await ctx.deps.client.getContainer(draftId);
        if (!folder || draft.type !== "mail-draft" || draft.deletedAt) {
            return { saved: false };
        }
        const reached = await providerFor(ctx.deps, accountId);
        if (!reached) {
            return { saved: false };
        }
        const { provider, settings } = reached;
        const messageId =
            textAt(draft, "messageId") ?? `<${randomUUID()}@${domainOf(settings.address || settings.username)}>`;
        try {
            // The server's drafts mailbox, not the folder's `path`: a save removes older copies, and
            // that is a deletion in whichever mailbox it is told (M4, see `serverDraftsPath`).
            const path = await serverDraftsPath(provider);
            if (!path || path !== textAt(folder, "path")) {
                ctx.deps.logger.warn(`saved no draft for ${accountId}: its drafts folder is not the server's ${path}`);
                return { saved: false };
            }
            const saved = await provider.saveDraft(path, {
                messageId,
                to: stringsAt(draft, "to"),
                cc: stringsAt(draft, "cc"),
                subject: textAt(draft, "subject") ?? draft.title,
                markdown,
                inReplyTo: textAt(draft, "inReplyTo") || undefined,
                references: stringsAt(draft, "references"),
                fromName
            });
            // Read again: the headers may have been written while the save was on the wire.
            const current = await ctx.deps.client.getContainer(draftId);
            if (current.deletedAt) {
                // Thrown away while it was being saved, so the copy just made is the one left over.
                await provider.removeDraft(path, messageId);
                return { saved: false };
            }
            await ctx.deps.client.updateContainer(draftId, {
                config: { ...configOf(current), messageId, upstream: { path, uid: saved.uid } }
            });
            // Handed back, not only written. `ctx.containers.get` answers a plugin out of the
            // shell's own store (ADR 0135), which the push has not necessarily reached yet — so a
            // composer merging its headers onto what it reads there can write this pointer back
            // out of the container moments after it was put in, and the sent mail then had no
            // upstream copy to take away. The composer keeps what this answers with and merges it
            // into every write of its own.
            return { saved: true, messageId, upstream: { path, uid: saved.uid } };
        } finally {
            await provider.close();
        }
    });
}

/**
 * The server's own drafts mailbox, from its `SPECIAL-USE` listing (or imapflow's inference from a
 * localised name) — never from a container.
 *
 * A folder's `path` and a draft's `upstream.path` are `config`, which anybody with `edit` on them can
 * write, and a draft's removal used to expunge by `Message-ID` from whichever mailbox its own config
 * named: `upstream: { path: "INBOX" }` and an id copied from a mirrored mail deleted that mail from
 * the owner's server for good (security review 2026-12-14, M4). The listing is the server's answer,
 * which nothing in the tree can change.
 */
async function serverDraftsPath(provider: MailProvider): Promise<string | undefined> {
    const folders = await provider.listFolders();
    return folders.find((folder) => folder.specialUse === "drafts" && !folder.noSelect)?.path;
}

/**
 * One draft's copies taken out of the server's drafts mailbox, by the rule of `draftCopiesToRemove`,
 * and logged either way: the upstream server's own log only ever names the account's owner. Answers
 * whether anything was removed.
 */
async function removeFromServerDrafts(
    ctx: MirrorContext,
    provider: MailProvider,
    accountId: string,
    draft: Container,
    messageId: string
): Promise<boolean> {
    const path = await serverDraftsPath(provider);
    if (!path) {
        return false;
    }
    const removal = await provider.removeDraft(path, messageId);
    const where = `draft ${draft.id} (${messageId}) in ${path} of account ${accountId}`;
    if (removal.refused) {
        ctx.deps.logger.warn(`kept the ${where}: ${removal.refused}`);
        return false;
    }
    // The platform's deletion event names nobody, so who threw the draft away cannot be logged here.
    ctx.deps.logger.info(`removed ${removal.removed.length} cop(ies) of the ${where}`);
    return removal.removed.length > 0;
}

/**
 * A draft sent or thrown away here: every copy of it taken out of the server's drafts mailbox.
 *
 * **The `Message-ID` is what identifies the copy, and the mailbox is the server's own drafts
 * mailbox**, asked of the server every time ({@link serverDraftsPath}) — never the `upstream.path`
 * the draft records, which is only this side's note of where it last saw the copy. A draft whose
 * pointer was lost — a container whose config was written over by a composer reading a stale row, a
 * draft saved by a version before it existed — is therefore removed the same way, which is what
 * "sending does not delete the draft" was.
 */
export async function discardDraftUpstream(ctx: MirrorContext, draft: Container): Promise<void> {
    const messageId = textAt(draft, "messageId");
    if (!messageId) {
        return;
    }
    const account = await ctx.drafts.accountOf(draft);
    if (!account) {
        return;
    }
    await ctx.exclusive(account.id, async () => {
        const reached = await providerFor(ctx.deps, account.id);
        if (!reached) {
            return;
        }
        try {
            await removeFromServerDrafts(ctx, reached.provider, account.id, draft, messageId);
        } finally {
            await reached.provider.close();
        }
    });
}

/**
 * The same removal, on a connection the caller already holds.
 *
 * What {@link discardDraftUpstream} does when the account is **already** open and locked — sending, where
 * the draft that has just become a mail has to stop being a draft upstream in the same breath.
 * Taking a second connection for it would mean a second IMAP login on the path a person is
 * waiting on, and waiting for the account's lock from inside the lock would deadlock.
 */
export async function removeDraftUpstreamWith(
    ctx: MirrorContext,
    provider: MailProvider,
    accountId: string,
    draft: Container
): Promise<boolean> {
    const messageId = textAt(draft, "messageId");
    if (!messageId) {
        return false;
    }
    return removeFromServerDrafts(ctx, provider, accountId, draft, messageId);
}
