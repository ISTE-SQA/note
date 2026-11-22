import { configOf, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { checkAttachments, MAX_ATTACHMENTS, MAX_INLINE_PARTS, readAttachments, storedHtml } from "./attachments.js";
import type { MailContext } from "./context.js";
import { MailCourier, readMailSending, type MailRequest, type MailSending } from "./courier.js";
import { ImapMailProvider, mintMessageId } from "./imap.js";
import { readSettings, senderName, type MailAttachment, type OutgoingMail } from "./provider.js";
import { ancestorOfType } from "./tree.js";

/**
 * Sending a mail a person wrote: the `send` handler, the courier that carries a draft's mail from the
 * moment it is accepted (`courier.ts`), and the submission and tidying both of them share — the copy
 * filed in `Sent`, the draft taken out of the server's drafts mailbox and out of the tree.
 *
 * A module of its own because it is one path end to end: what is checked when Send is pressed, what
 * is recorded on the draft, and what every attempt does, whichever of the two started it.
 */

/** A {@link MailContext} with the process's one courier, which takes over every mail with a draft. */
export interface SendingContext extends MailContext {
    readonly courier: MailCourier;
}

/** What the composer sends with `send`. */
interface SendPayload {
    to?: string[];
    cc?: string[];
    subject?: string;
    markdown?: string;
    inReplyTo?: string;
    references?: string[];
    /** File containers to send along — what a forward carries. */
    attachmentIds?: string[];
    /** The body as HTML, with tables and pictures written in (ADR 0025). */
    html?: string;
    /** The same, stored against the draft, for a body too large to carry here. */
    htmlBlobId?: unknown;
    /** Who is sending, for the `From` line of an account that names nobody itself. */
    fromName?: unknown;
    /** File containers the HTML shows by `cid:`. Read under the same rule as an attachment. */
    inline?: { id?: unknown; cid?: unknown }[];
    /**
     * The draft this mail *is*. With one, the service takes the mail over (`courier.ts`): it records
     * the request on the draft, sends it, and deletes the draft once it has gone — out of the
     * server's drafts mailbox too (ADR 0164).
     */
    draftId?: unknown;
}

function inlineParts(payload: SendPayload): { id: string; cid: string }[] {
    return (Array.isArray(payload.inline) ? payload.inline : []).flatMap((part) =>
        typeof part?.id === "string" && typeof part.cid === "string" ? [{ id: part.id, cid: part.cid }] : []
    );
}

/**
 * The files one mail carries, read under the attachment rule ({@link readAttachments}): its
 * attachments first, then the pictures its HTML shows by `cid:`, each under its own bound.
 */
async function mailFiles(
    context: MailContext,
    attachmentIds: string[],
    inline: { id: string; cid: string }[],
    envelope: PluginRpcEnvelope
): Promise<MailAttachment[]> {
    return [
        ...(await readAttachments(context, attachmentIds, envelope)),
        ...(await readAttachments(
            context,
            inline.map((part) => part.id),
            envelope,
            new Map(inline.map((part) => [part.id, part.cid])),
            MAX_INLINE_PARTS
        ))
    ];
}

/**
 * One mail submitted from one account, and its copy filed in `Sent` — the part every send shares.
 * `onSubmitted` runs the moment the SMTP server has taken it (`ImapMailProvider.send`).
 */
async function submitMail(
    context: MailContext,
    account: Container,
    message: OutgoingMail,
    options: { messageId?: string; onSubmitted?: () => Promise<void>; signal?: AbortSignal; draftId?: string } = {}
): Promise<{ filed: boolean; draftRemoved: boolean }> {
    const { logger } = context;
    const secrets = await context.client.getSecrets(account.id);
    const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
    const provider = new ImapMailProvider(settings);
    let sent;
    let draft: Container | undefined;
    try {
        sent = await provider.send(message, options);
        // The mail has gone, so the draft it was written in is not one any more — here, in a moment,
        // and upstream now, on the connection that is already open.
        draft = options.draftId ? await unmakeDraft(context, options.draftId, account, provider) : undefined;
    } finally {
        await provider.close();
    }
    const draftRemoved = await removeSentDraft(context, draft);

    if (sent.appended) {
        logger.info(`sent ${sent.messageId} from ${account.title}, filed in ${sent.appended.path}`);
        // The copy is upstream; the container that shows it is one mirror pass away. Started rather
        // than awaited: reading the account is seconds of IMAP that has nothing to do with whether the
        // mail went.
        void context
            .mirror()
            .syncAccount(account.id)
            .catch((error: unknown) => {
                logger.warn(`could not mirror ${account.title} after sending`, error);
            });
    } else {
        // Said once, plainly. The mail has gone; what is missing is the record of it, and a person who
        // sees nothing in Sent afterwards deserves this line in the log.
        logger.warn(`sent ${sent.messageId} from ${account.title} but could not file a copy`, sent.appendError);
    }
    return { filed: Boolean(sent.appended), draftRemoved };
}

/** The HTML a request carries in the draft's config at most; more is stored as a file under the draft. */
const HTML_IN_REQUEST = 32 * 1024;

/**
 * The body's HTML as the courier will hold it: in the request when it is small, as a file stored
 * under the draft when it is large or already one — a stored one checked now to be this draft's.
 */
async function outboundHtml(
    context: MailContext,
    payload: SendPayload,
    draft: Container,
    envelope: PluginRpcEnvelope
): Promise<{ html: string | undefined; htmlBlobId: string | undefined }> {
    let html = typeof payload.html === "string" ? payload.html : undefined;
    let htmlBlobId = typeof payload.htmlBlobId === "string" && payload.htmlBlobId ? payload.htmlBlobId : undefined;
    if (htmlBlobId) {
        // Read now, so a body that is not this draft's ends here rather than in a retry.
        await storedHtml(context, htmlBlobId, draft.id, envelope);
    } else if (html !== undefined && html.length > HTML_IN_REQUEST) {
        // Kept out of the config, which every window holding the draft is sent on every change.
        const stored = await context.client.uploadBlob(draft.id, new TextEncoder().encode(html), {
            contentType: "text/html",
            role: "outbound"
        });
        htmlBlobId = stored.id;
        html = undefined;
    }
    return { html, htmlBlobId };
}

/** The headers that thread a reply into its conversation, when the request carries them. */
function threadingOf(payload: SendPayload): { inReplyTo?: string; references?: string[] } {
    return {
        ...(typeof payload.inReplyTo === "string" && payload.inReplyTo ? { inReplyTo: payload.inReplyTo } : {}),
        ...(Array.isArray(payload.references)
            ? { references: payload.references.filter((entry) => typeof entry === "string") }
            : {})
    };
}

/**
 * The files a request names — bounded as a send bounds them — once every one of them has been checked
 * as the person pressing Send's to send ({@link checkAttachments}).
 */
async function checkedFiles(
    context: MailContext,
    payload: SendPayload,
    envelope: PluginRpcEnvelope
): Promise<{ attachmentIds: string[]; inline: { id: string; cid: string }[] }> {
    const inline = inlineParts(payload);
    const attachmentIds = (payload.attachmentIds ?? [])
        .filter((id) => typeof id === "string")
        .slice(0, MAX_ATTACHMENTS);
    await checkAttachments(
        context,
        [...attachmentIds, ...inline.map((part) => part.id).slice(0, MAX_INLINE_PARTS)],
        envelope
    );
    return { attachmentIds, inline };
}

/**
 * **A person asked for this mail to be sent; from here it is this service's** (`courier.ts`).
 *
 * Everything that decides whether it *may* go is checked now, against the request the platform
 * authorised — the draft is in this account, every attachment is one this person may send, a stored
 * body is this draft's — so a refusal is said to the person pressing Send. Then the request is
 * recorded on the draft and answered; submitting, retrying and the tidying after are the courier's.
 */
async function acceptMail(
    context: SendingContext,
    envelope: PluginRpcEnvelope,
    account: Container,
    payload: SendPayload,
    draftId: string
): Promise<Record<string, unknown>> {
    const draft = await context.client.findContainer(draftId);
    if (!draft || draft.deletedAt) {
        // Gone with its send — an earlier request whose answer was lost, a queued one delivered twice —
        // or thrown away. Only the first is a mail that went.
        if (draft && readMailSending(draft)?.state === "sent") {
            return { sent: true, already: true };
        }
        throw new Error("That draft is gone, so there is nothing to send.");
    }
    if (draft.type !== "mail-draft") {
        throw new Error("That is not a mail draft.");
    }
    if ((await ancestorOfType(context, draft, "mail-account")).id !== account.id) {
        throw new Error("That draft is not in this account");
    }
    const to = (payload.to ?? []).filter((address) => typeof address === "string" && address.trim());
    if (to.length === 0) {
        throw new Error("This needs somebody to send it to.");
    }
    const { attachmentIds, inline } = await checkedFiles(context, payload, envelope);
    const { html, htmlBlobId } = await outboundHtml(context, payload, draft, envelope);
    const settings = (account.config as Record<string, unknown> | null) ?? {};
    const from =
        typeof settings.address === "string" && settings.address ? settings.address : String(settings.username ?? "");
    await context.courier.accept(draft, {
        accountId: account.id,
        to,
        cc: (payload.cc ?? []).filter((address) => typeof address === "string" && address.trim()),
        subject: typeof payload.subject === "string" ? payload.subject : "",
        markdown: typeof payload.markdown === "string" ? payload.markdown : "",
        ...(html !== undefined ? { html } : {}),
        ...(htmlBlobId ? { htmlBlobId } : {}),
        attachmentIds,
        inline,
        ...threadingOf(payload),
        ...(senderName(payload.fromName) ? { fromName: senderName(payload.fromName) } : {}),
        requestedBy: envelope.userId ?? "",
        messageId: mintMessageId(from)
    });
    return { accepted: true };
}

/**
 * Sends a new mail, or a reply when the envelope names the message it answers.
 *
 * With a draft — which is every mail the composer sends — the request is accepted and answered
 * at once, and the courier sends it ({@link acceptMail}). Without one it is sent while the
 * caller waits, as it always was.
 */
export async function sendMail(context: SendingContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const payload = (envelope.payload ?? {}) as SendPayload;
    // The container the action is *about* is the account, and the platform has already
    // checked that this user may edit it. Resolving the settings here rather than trusting
    // anything in the payload is what stops a crafted call from sending through somebody
    // else's server.
    const account = await context.client.getContainer(envelope.containerId);
    if (account.type !== "mail-account") {
        throw new Error("send must be called on a mail account");
    }
    if (typeof payload.draftId === "string" && payload.draftId) {
        return acceptMail(context, envelope, account, payload, payload.draftId);
    }
    const inline = inlineParts(payload);
    const html = typeof payload.html === "string" ? payload.html : undefined;
    const attachments = await mailFiles(context, payload.attachmentIds ?? [], inline, envelope);
    const sent = await submitMail(context, account, {
        to: payload.to ?? [],
        cc: payload.cc ?? [],
        subject: payload.subject ?? "",
        markdown: payload.markdown ?? "",
        html,
        inReplyTo: payload.inReplyTo,
        references: payload.references,
        attachments,
        fromName: senderName(payload.fromName)
    });
    return { sent: true, filed: sent.filed, draftRemoved: false };
}

/** Every mail draft on the platform, for the courier's sweep. */
async function* everyDraft(context: MailContext): AsyncIterable<Container> {
    yield* context.client.iterateByType("mail-draft");
}

/** The courier's `writeSending`: `sending` written over what the draft says now. */
async function writeSending(context: MailContext, draftId: string, sending: MailSending | undefined): Promise<void> {
    // Over what the draft says *now*, and replacing `sending` whole, so a cleared error is cleared.
    // The desktop's `queuedAt` goes with the first write: the queue has delivered the request.
    const current = await context.client.getContainer(draftId);
    const rest = { ...configOf(current) };
    delete rest.sending;
    delete rest.queuedAt;
    await context.client.updateContainer(draftId, { config: sending ? { ...rest, sending } : rest });
}

/** The courier's `submit`: one attempt at a recorded request, with every file checked again. */
async function submitRequest(
    context: MailContext,
    draft: Container,
    request: MailRequest,
    submitted: () => Promise<void>,
    signal: AbortSignal
): Promise<void> {
    const account = await context.client.getContainer(request.accountId);
    // As the person who pressed Send: their right to each file is checked again on every attempt,
    // so one taken away while the mail waited is not sent on their behalf afterwards.
    const asked = { containerId: account.id, userId: request.requestedBy } as PluginRpcEnvelope;
    const html = request.htmlBlobId ? await storedHtml(context, request.htmlBlobId, draft.id, asked) : request.html;
    const attachments = await mailFiles(context, request.attachmentIds, request.inline, asked);
    await submitMail(
        context,
        account,
        {
            to: request.to,
            cc: request.cc,
            subject: request.subject,
            markdown: request.markdown,
            html,
            inReplyTo: request.inReplyTo,
            references: request.references,
            attachments,
            fromName: request.fromName
        },
        { messageId: request.messageId, onSubmitted: submitted, signal, draftId: draft.id }
    );
}

/** The courier's `finish`: the tidying after a mail that has gone, for a draft still here. */
async function finishRequest(context: MailContext, draft: Container, request: MailRequest): Promise<void> {
    // Normally done inside `submit`, on the connection that sent it; this is for a draft marked
    // sent by a run that stopped before the tidying.
    const current = await context.client.getContainer(draft.id).catch(() => undefined);
    if (!current || current.deletedAt) {
        return;
    }
    const account = await context.client.getContainer(request.accountId);
    const secrets = await context.client.getSecrets(account.id);
    const provider = new ImapMailProvider(readSettings(configOf(account), secrets));
    let unmade: Container | undefined;
    try {
        unmade = await unmakeDraft(context, draft.id, account, provider);
    } finally {
        await provider.close();
    }
    await removeSentDraft(context, unmade);
}

/**
 * The process's courier (`courier.ts`), wired to this service's client: it reads and writes drafts
 * through it and submits through {@link submitMail}. Made once, by `main.ts`.
 */
export function makeCourier(context: MailContext): MailCourier {
    return new MailCourier({
        logger: context.logger,
        key: context.token,
        // An outage throws: a run is then logged by `start` and picked up by the sweep, and a cancel
        // reports the failure instead of saying a send was stopped that may not have been.
        getDraft: (draftId) => context.client.findContainer(draftId),
        writeSending: (draftId, sending) => writeSending(context, draftId, sending),
        listDrafts: () => everyDraft(context),
        submit: (draft, request, submitted, signal) => submitRequest(context, draft, request, submitted, signal),
        finish: (draft, request) => finishRequest(context, draft, request)
    });
}

/**
 * The draft a sent mail was written in, taken out of the server's drafts mailbox (ADR 0164).
 *
 * Refused rather than skipped when the draft is somebody else's: the account is what the platform
 * has checked this person may edit, so a crafted call naming a draft outside it would otherwise
 * delete through this account's credential. The same check `saveDraft` makes, for the same reason.
 *
 * A failure is logged and swallowed. The mail has left; telling the person it did not, because the
 * tidying after it failed, is how a mail gets sent twice.
 */
async function unmakeDraft(
    context: MailContext,
    draftId: unknown,
    account: Container,
    provider: ImapMailProvider
): Promise<Container | undefined> {
    const { logger } = context;
    if (typeof draftId !== "string" || !draftId) {
        return undefined;
    }
    let draft: Container;
    try {
        draft = await context.client.getContainer(draftId);
        if (draft.type !== "mail-draft") {
            return undefined;
        }
        if ((await ancestorOfType(context, draft, "mail-account")).id !== account.id) {
            throw new Error("That draft is not in this account");
        }
    } catch (error) {
        logger.warn(`could not remove the sent draft ${draftId} from the server`, error);
        return undefined;
    }
    try {
        if (await context.mirror().removeDraftWith(provider, account.id, draft)) {
            logger.info(`removed the sent draft ${draftId} from the server's drafts mailbox`);
        }
    } catch (error) {
        logger.warn(`could not remove the sent draft ${draftId} from the server`, error);
    }
    return draft;
}

/**
 * The container a sent mail was written in, deleted — by the service, because the window that pressed
 * Send may be long gone: a mail the desktop app queued is delivered when the machine is online again,
 * with nobody looking. Answers whether it went. The mail has been sent either way, so a failure here
 * is a draft left over, said in the log, and never a failed send.
 */
async function removeSentDraft(context: MailContext, draft: Container | undefined): Promise<boolean> {
    if (!draft) {
        return false;
    }
    try {
        await context.client.deleteContainer(draft.id);
        return true;
    } catch (error) {
        context.logger.warn(`sent a mail but could not delete its draft ${draft.id}`, error);
        return false;
    }
}
