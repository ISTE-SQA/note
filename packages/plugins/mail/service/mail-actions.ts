import { configOf, type PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";
import { ancestorOfType, mailsOf } from "./tree.js";

/**
 * What a person does to mail that is already here, on one message or a whole conversation: marks it
 * read, or moves it — Delete, Junk, Not junk (ADR 0164). A module of its own because both act on the
 * server first and on our copy after, and both have to find each mail's own upstream mailbox.
 */

/**
 * Delete, Junk and Not junk, on one mail or a whole conversation (ADR 0164).
 *
 * The container the platform checked is the one named, and every mail moved is that one or inside it.
 * The moving is the mirror's, under the account's lock: a pass filing into a conversation while it is
 * being emptied is how a thread keeps a mail it has lost.
 */
export async function moveMail(
    context: MailContext,
    envelope: PluginRpcEnvelope,
    to: "trash" | "junk" | "inbox"
): Promise<{ moved: number }> {
    const { logger } = context;
    const target = await context.client.getContainer(envelope.containerId);
    if (target.type !== "mail-message" && target.type !== "mail-thread") {
        throw new Error("Only a mail or a conversation can be moved");
    }
    const messages = await mailsOf(context, target);
    const folder = await ancestorOfType(context, target, "mail-folder");
    const account = await ancestorOfType(context, folder, "mail-account");
    const fallback = configOf(folder).path;
    const mirror = context.mirror();
    // Who asked, beside whose account it ran on: every one of these runs on the owner's credential,
    // and on a shared account (ADR 0112) the upstream server's own log names only the owner.
    logger.info(`moving ${messages.length} mail(s) in ${account.title} to ${to}`, {
        accountId: account.id,
        userId: envelope.userId
    });
    const moved = await mirror.moveMail(
        account.id,
        messages,
        to,
        typeof fallback === "string" ? fallback : undefined,
        envelope.userId
    );
    // Where it went is mirrored now rather than in a minute: whoever pressed Delete may open Trash next.
    void mirror.syncAccount(account.id).catch((error: unknown) => {
        logger.warn(`could not mirror ${account.title} after moving mail`, error);
    });
    return { moved };
}

/**
 * "I have read this" — flagged `\Seen` on the server, then recorded on our own copy.
 *
 * Called on a **message** or on a **thread**, because both are things somebody opens: a mail
 * that nobody has replied to sits in its folder as itself, and a conversation is opened as a
 * whole. A thread marks every message in it, which is what a conversation view means by being
 * read and what every mail client that groups by conversation does.
 *
 * Both halves are needed. The list draws its bold rows from `config.seen`, so without the local
 * write nothing on screen changes; and `seen` is a property of the mailbox rather than of this
 * copy of it, so without the IMAP store the mail is still new on the phone in your pocket — and
 * comes back new here the first time the folder's `UIDVALIDITY` changes and its flags are
 * learned again from scratch.
 *
 * Upstream first, and the local write only for the uids that were flagged: a mail we have said
 * is read and the server has not is the one state that cannot be recovered from, because
 * nothing will ever tell us it is still unread.
 */
export async function markRead(context: MailContext, envelope: PluginRpcEnvelope): Promise<{ read: number }> {
    const target = await context.client.getContainer(envelope.containerId);
    if (target.type !== "mail-message" && target.type !== "mail-thread") {
        throw new Error("read must be called on a message or a thread");
    }

    const messages = await mailsOf(context, target);
    // A uid of zero is a message mirrored without one — there is nothing on the server to
    // flag, and asking to store on uid 0 is a malformed command rather than a no-op.
    const flagged = messages.filter((message) => {
        const config = configOf(message);
        return config.seen !== true && typeof config.uid === "number" && config.uid > 0;
    });
    if (flagged.length === 0) {
        // The overwhelmingly common case: opening a mail that has already been read. It costs
        // one listing and no connection, which is what lets this be called on every open.
        return { read: 0 };
    }

    /**
     * Grouped, upstream, by the folder each message came *from*, which is not the folder it sits in.
     *
     * A conversation is account-wide (ADR 0027): the reply you sent is filed by the server in
     * `Sent` and lives here inside the thread in `INBOX`, so its uid belongs to a mailbox its
     * parent knows nothing about. Marking it read against the thread's folder would `STORE`
     * that uid in `INBOX` — flagging whichever unrelated mail happens to hold it.
     *
     * The path each message was mirrored from is on the message. The folder above is the
     * fallback for anything mirrored before it was.
     *
     * The local write is the mirror's, under the account's lock (`mirror/reading.ts`): a flag pass
     * that read the mail unread just before the store would otherwise write that back over it.
     */
    const folder = await ancestorOfType(context, target, "mail-folder");
    const account = await ancestorOfType(context, folder, "mail-account");
    const fallback = configOf(folder).path;
    const read = await context
        .mirror()
        .markRead(account.id, flagged, typeof fallback === "string" ? fallback : undefined);
    return { read };
}
