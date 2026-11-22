import { ownedOrUnder } from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";
import type { MailAttachment } from "./provider.js";

/**
 * What a sent mail may carry that the request did not: files from the tree, and a body stored
 * against its draft — and the one rule ({@link mayAttach}) that decides whether the person pressing
 * Send may carry them.
 *
 * A module of its own because the rule is a security boundary (security audit 2026-09-07, M2) that the
 * immediate send, the courier's every attempt and the acceptance check all go through, and it has to
 * read the same everywhere.
 */

/** A forward carries what a mail carries; a crafted list of ids does not become an unbounded read. */
export const MAX_ATTACHMENTS = 25;
/**
 * The pictures a body shows by `cid:`, counted apart from the attachments. A reply quoting a long
 * Outlook thread carries every signature's logo and social icons of every message in it — dozens, each
 * a few kilobytes — and sharing the attachments' bound sent a forward's real files short for them.
 */
export const MAX_INLINE_PARTS = 100;
/** The most HTML a stored body may hold, read from the platform rather than carried in the request. */
const MAX_STORED_HTML_BYTES = 20 * 1024 * 1024;

/** How far above a file its account can sit: message, folder, and a folder's folders. */
const ATTACHMENT_DEPTH = 8;

/**
 * A file that is not the sender's to send.
 *
 * Its own type because it travels out through the same `catch` that forgives an attachment which
 * could not be fetched, and the two must not be confused: one is a mail that goes without a file,
 * the other is a mail that does not go.
 */
class RefusedAttachment extends Error {}

/**
 * Whether the person this call is running for may send this file at all.
 *
 * Two ways to be allowed, and a file needs one of them:
 *
 * - **They own it.** Ownership follows the tree (ADR 0112), so this covers the whole of their own
 *   space — which is what a forward out of one of their accounts through another one is.
 * - **It is inside the account being sent from.** Whoever may act on that account may read what is
 *   underneath it, and the platform established that at `edit` before it forwarded this call. This
 *   is the shared-account case (ADR 0112), where the files belong to the person who shared it.
 *
 * A parent that cannot be read ends the walk as a refusal rather than an error: the question is
 * whether this file is demonstrably reachable, and an unreadable ancestor does not demonstrate it.
 */
async function mayAttach(context: MailContext, container: Container, envelope: PluginRpcEnvelope): Promise<boolean> {
    return ownedOrUnder(context.client, container, envelope, ATTACHMENT_DEPTH);
}

/**
 * The bytes behind a set of file containers, for a mail that is forwarding them.
 *
 * Read here rather than uploaded by the browser. The bytes are already in the platform's storage, and
 * a forward that made the reader upload them again would move a 20MB attachment twice across the
 * network to end up where it started — on a connection that is usually the slowest of the three.
 *
 * **Whose files, though.** The platform checks the container the envelope names — the account — and
 * nothing else in the payload, and this service's token answers `edit` for any container of a type
 * it declares, whoever owns it (ADR 0010). So an id in this list carries no permission of its own,
 * and until {@link mayAttach} it did not need to: naming a stranger's attachment here would mail
 * their file to whoever asked (security audit 2026-09-07, M2). The same shape was already closed
 * once in `loadImages`, which intersects with the message's own HTML for the same reason.
 */
export async function readAttachments(
    context: MailContext,
    ids: string[],
    envelope: PluginRpcEnvelope,
    cids: ReadonlyMap<string, string> = new Map(),
    limit = MAX_ATTACHMENTS
): Promise<MailAttachment[]> {
    const { logger } = context;
    const attachments: MailAttachment[] = [];
    for (const id of ids.slice(0, limit)) {
        try {
            const container = await context.client.getContainer(id);
            if (!(await mayAttach(context, container, envelope))) {
                logger.warn(`refused attachment ${id}: not ${envelope.userId}'s to send from ${envelope.containerId}`);
                // Thrown rather than skipped, and rethrown past the tolerance below. A file that
                // could not be read is a mail that goes without it; a file that was never this
                // person's is a mail that does not go.
                throw new RefusedAttachment("That attachment is not yours to send.");
            }
            const config = (container.config as Record<string, unknown> | null) ?? {};
            const blobId = typeof config.blobId === "string" ? config.blobId : undefined;
            if (!blobId) {
                continue;
            }
            const url = `${context.baseUrl}/api/blobs/${encodeURIComponent(blobId)}/content?containerId=${encodeURIComponent(id)}`;
            const response = await fetch(url, { headers: { authorization: `Bearer ${context.token}` } });
            if (!response.ok) {
                logger.warn(`could not read the attachment ${id}: ${response.status}`);
                continue;
            }
            attachments.push({
                filename: typeof config.filename === "string" ? config.filename : container.title,
                contentType: typeof config.contentType === "string" ? config.contentType : "application/octet-stream",
                content: new Uint8Array(await response.arrayBuffer()),
                ...(cids.has(id) ? { cid: cids.get(id) } : {})
            });
        } catch (error) {
            if (error instanceof RefusedAttachment) {
                throw error;
            }
            // A forward whose attachment cannot be read still goes: the words are the message, and a
            // send that fails outright because of one file is a worse outcome than one that arrives
            // with a note missing.
            logger.warn(`could not read the attachment ${id}`, error);
        }
    }
    return attachments;
}

/**
 * A body the composer stored rather than sent in the request, because it was too large to carry
 * (`MailDraft.vue`): a quoted newsletter, or the last reply of a long Outlook thread.
 *
 * Read through the **draft** it was stored against, and only one this person may send from — the
 * same rule as an attachment ({@link mayAttach}). The blob id alone carries no permission: this
 * service's token reads any draft, so naming somebody else's draft here would otherwise send their
 * words under this person's name.
 */
export async function storedHtml(
    context: MailContext,
    blobId: unknown,
    draftId: unknown,
    envelope: PluginRpcEnvelope
): Promise<string | undefined> {
    if (typeof blobId !== "string" || !blobId) {
        return undefined;
    }
    if (typeof draftId !== "string" || !draftId) {
        throw new Error("A stored body has to name the draft it was written in.");
    }
    const draft = await context.client.getContainer(draftId);
    if (draft.type !== "mail-draft" || !(await mayAttach(context, draft, envelope))) {
        throw new Error("That draft is not yours to send.");
    }
    const bytes = await context.client.readBlob(blobId, draft.id);
    if (bytes.byteLength > MAX_STORED_HTML_BYTES) {
        throw new Error("This mail is too large to send.");
    }
    return new TextDecoder().decode(bytes);
}

/** Refuses the send when any of these files is one the person pressing Send may not attach. */
export async function checkAttachments(
    context: MailContext,
    ids: string[],
    envelope: PluginRpcEnvelope
): Promise<void> {
    for (const id of ids) {
        // Fails open on a read error: `readAttachments` reads the file again and checks it with
        // `mayAttach` before it reads any bytes, and skips one it cannot read.
        const holder = await context.client.getContainer(id).catch((error: unknown) => {
            context.logger.warn(`could not check the attachment ${id} before sending`, error);
            return undefined;
        });
        if (holder && !(await mayAttach(context, holder, envelope))) {
            context.logger.warn(
                `refused attachment ${id}: not ${envelope.userId}'s to send from ${envelope.containerId}`
            );
            throw new RefusedAttachment("That attachment is not yours to send.");
        }
    }
}
