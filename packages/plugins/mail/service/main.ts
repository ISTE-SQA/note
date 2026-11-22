import {
    BulkJobs,
    definePluginService,
    escapeSnippet,
    mirrorAction,
    readMirrorInput,
    readSearchInput,
    safePublicFetch,
    searchAction,
    serveRpc,
    toTextAction,
    type Logger
} from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { MailCourier, readMailSending, type MailSending } from "./courier.js";
import { ImapMailProvider, mintMessageId, tlsInsecure } from "./imap.js";
import { searchContacts } from "./contacts.js";
import { MailMirror } from "./mirror.js";
import { readSettings, senderName, type MailAttachment, type OutgoingMail } from "./provider.js";
import { summarise, threadDates, withSummary } from "../src/lib/thread.js";

/**
 * The mail plugin's backend service (D9) — the first one in this repository, and the reason
 * `@note/plugin-sdk-server` exists.
 *
 * It holds two things and no more: open IMAP connections, and the poll timer. Everything durable —
 * which accounts exist, what has been mirrored, how far each folder was read — lives in the platform
 * as containers, so this process can be killed at any moment and started again with no state to
 * recover. It has no database credential and no object-storage credential, because there is nothing
 * here for one to open.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[mail] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[mail] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[mail] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[mail] ${message}`, meta ?? "")
};

// Throws for `MAIL_TLS_INSECURE=true` in production, so a deployment with the development switch left
// on never starts rather than starting and sending passwords unprotected on its first poll.
tlsInsecure();

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
/**
 * `MAIL_SERVICE_TOKEN` first, because one `.env` carries a token per service and they are all
 * different: a shared `NOTE_SERVICE_TOKEN` is only meaningful to a process that is the only service
 * in its environment, which is the deployed shape (one container each) rather than the development
 * one (one `.env`, several services).
 */
const token = process.env.MAIL_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.MAIL_SERVICE_PORT ?? 4311);
/** How often every account is re-read. IMAP IDLE would be better and is carried forward. */
const pollMs = Number(process.env.MAIL_POLL_MS ?? 60_000);
/**
 * The gap between pages of a whole-history import (ADR 0027).
 *
 * A page is twenty-five mails *with their bodies and attachments*, which is an order of magnitude
 * heavier than a page of chat, so this is longer than the chat mirror's second and a half. Two
 * seconds is about seven hundred mails a minute — slower than a person scrolling, which is the pace
 * this is meant to keep, and the reason "import everything" can be offered at all.
 */
const importPaceMs = Number(process.env.MAIL_IMPORT_PACE_MS ?? 2_000);

/** Bounds on fetching a message's remote images, so one click cannot become an unbounded crawl. */
const MAX_IMAGES = 40;
/** A forward carries what a mail carries; a crafted list of ids does not become an unbounded read. */
const MAX_ATTACHMENTS = 25;
/**
 * The pictures a body shows by `cid:`, counted apart from the attachments. A reply quoting a long
 * Outlook thread carries every signature's logo and social icons of every message in it — dozens, each
 * a few kilobytes — and sharing the attachments' bound sent a forward's real files short for them.
 */
const MAX_INLINE_PARTS = 100;
/** The most HTML a stored body may hold, read from the platform rather than carried in the request. */
const MAX_STORED_HTML_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;

if (!token) {
    logger.error(
        "MAIL_SERVICE_TOKEN is not set. Issue one with `npm run plugin:token dev.note.mail` and put it " +
            "in .env as MAIL_SERVICE_TOKEN."
    );
    process.exit(1);
}

/** The three iMIP methods this service will put on a part. Anything else is a request (ADR 0029). */
function methodOf(value: unknown): "REQUEST" | "REPLY" | "CANCEL" {
    const upper = typeof value === "string" ? value.toUpperCase() : "";
    return upper === "REPLY" || upper === "CANCEL" ? upper : "REQUEST";
}

/** One mirror for the process: it holds the per-account lock that keeps two passes from overlapping. */
let mirror: MailMirror | undefined;

/** Whole-history imports in flight, one per account, paced and cancellable (ADR 0027). */
const imports = new BulkJobs({ paceMs: importPaceMs });

/**
 * The account behind whatever the search was called on, and the mailbox to narrow to when there is one.
 *
 * The panel is per container (ADR 0059), so `Ctrl+F` in a folder and `Ctrl+F` in an account are two
 * different questions and both arrive here. A folder narrows the search to its own mailbox; anything
 * else searches the account. Resolved from the tree rather than from anything in the payload, which is
 * what stops a crafted call from searching somebody else's mailbox.
 */
async function accountFor(
    containerId: string,
    containerType: string
): Promise<{ account: Container; folderPath?: string }> {
    const container = await service.client.getContainer(containerId);
    if (containerType === "mail-account") {
        return { account: container };
    }
    if (containerType === "mail-folder") {
        const config = (container.config as Record<string, unknown> | null) ?? {};
        const path = typeof config.path === "string" ? config.path : undefined;
        if (!container.parentId) {
            throw new Error("That folder is not in an account");
        }
        const account = await service.client.getContainer(container.parentId);
        // A folder inside a folder: the account is further up, and the search is still the account's
        // to authorise. Walking rather than assuming keeps a nested mailbox working.
        if (account.type !== "mail-account") {
            const { account: outer } = await accountFor(account.id, account.type);
            return { account: outer, ...(path && { folderPath: path }) };
        }
        return { account, ...(path && { folderPath: path }) };
    }
    throw new Error("Only a mail account or a folder can be searched upstream");
}

/**
 * A snippet from the subject, with the words marked where they appear in it.
 *
 * The whole of what an envelope-only search can quote — see the handler. `escapeSnippet` first,
 * because a subject is somebody else's text and `<mark>` is the only markup a snippet may carry.
 */
function markSubject(subject: string, query: string): string {
    const safe = escapeSnippet(subject);
    const needle = query.trim();
    if (!needle) {
        return safe;
    }
    const at = safe.toLowerCase().indexOf(escapeSnippet(needle).toLowerCase());
    if (at < 0) {
        // The match was in the body, which this did not fetch. An empty snippet is honest; the
        // subject repeated as if it were the match is not.
        return "";
    }
    const length = escapeSnippet(needle).length;
    return `${safe.slice(0, at)}<mark>${safe.slice(at, at + length)}</mark>${safe.slice(at + length)}`;
}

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
async function mayAttach(container: Container, envelope: PluginRpcEnvelope): Promise<boolean> {
    if (container.ownerId === envelope.userId) {
        return true;
    }
    let parentId = container.parentId;
    for (let hop = 0; parentId !== null && hop < ATTACHMENT_DEPTH; hop += 1) {
        if (parentId === envelope.containerId) {
            return true;
        }
        try {
            parentId = (await service.client.getContainer(parentId)).parentId;
        } catch {
            return false;
        }
    }
    return false;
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
async function readAttachments(
    ids: string[],
    envelope: PluginRpcEnvelope,
    cids: ReadonlyMap<string, string> = new Map(),
    limit = MAX_ATTACHMENTS
): Promise<MailAttachment[]> {
    const attachments: MailAttachment[] = [];
    for (const id of ids.slice(0, limit)) {
        try {
            const container = await service.client.getContainer(id);
            if (!(await mayAttach(container, envelope))) {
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
            const url = `${baseUrl}/api/blobs/${encodeURIComponent(blobId)}/content?containerId=${encodeURIComponent(id)}`;
            const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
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
async function storedHtml(blobId: unknown, draftId: unknown, envelope: PluginRpcEnvelope): Promise<string | undefined> {
    if (typeof blobId !== "string" || !blobId) {
        return undefined;
    }
    if (typeof draftId !== "string" || !draftId) {
        throw new Error("A stored body has to name the draft it was written in.");
    }
    const draft = await service.client.getContainer(draftId);
    if (draft.type !== "mail-draft" || !(await mayAttach(draft, envelope))) {
        throw new Error("That draft is not yours to send.");
    }
    const bytes = await service.client.readBlob(blobId, draft.id);
    if (bytes.byteLength > MAX_STORED_HTML_BYTES) {
        throw new Error("This mail is too large to send.");
    }
    return new TextDecoder().decode(bytes);
}

/**
 * Delete, Junk and Not junk, on one mail or a whole conversation (ADR 0164).
 *
 * The container the platform checked is the one named, and every mail moved is that one or inside it.
 * The moving is the mirror's, under the account's lock: a pass filing into a conversation while it is
 * being emptied is how a thread keeps a mail it has lost.
 */
async function moveMail(envelope: PluginRpcEnvelope, to: "trash" | "junk" | "inbox"): Promise<{ moved: number }> {
    const target = await service.client.getContainer(envelope.containerId);
    if (target.type !== "mail-message" && target.type !== "mail-thread") {
        throw new Error("Only a mail or a conversation can be moved");
    }
    const messages: Container[] = [];
    if (target.type === "mail-message") {
        messages.push(target);
    } else {
        for await (const child of service.client.iterateChildren(target.id)) {
            if (child.type === "mail-message") {
                messages.push(child);
            }
        }
    }
    const folder = await ancestorOfType(target, "mail-folder");
    const account = await ancestorOfType(folder, "mail-account");
    const fallback = configOf(folder).path;
    mirror ??= new MailMirror({ client: service.client, logger });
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
 * A name for an image fetched out of a mail body.
 *
 * The last path segment when the URL has one worth reading, and the content type's extension when it
 * does not — tracking pixels are routinely `/p?id=8f2a1c` and would otherwise all be called the same
 * thing. It is a label on a container in a tree, so it has to be legible before it has to be exact.
 */
function imageNameFrom(url: string, contentType: string): string {
    const extension = contentType.split("/")[1]?.split(";")[0]?.trim() || "img";
    try {
        const name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "");
        if (/\.[a-z0-9]{2,4}$/i.test(name) && name.length <= 80) {
            return name;
        }
        return `${new URL(url).hostname}.${extension}`;
    } catch {
        return `image.${extension}`;
    }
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
 * One mail submitted from one account, and its copy filed in `Sent` — the part every send shares.
 * `onSubmitted` runs the moment the SMTP server has taken it (`ImapMailProvider.send`).
 */
async function submitMail(
    account: Container,
    message: OutgoingMail,
    options: { messageId?: string; onSubmitted?: () => Promise<void>; signal?: AbortSignal; draftId?: string } = {}
): Promise<{ filed: boolean; draftRemoved: boolean }> {
    const secrets = await service.client.getSecrets(account.id);
    const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
    const provider = new ImapMailProvider(settings);
    let sent;
    let draft: Container | undefined;
    try {
        sent = await provider.send(message, options);
        // The mail has gone, so the draft it was written in is not one any more — here, in a moment,
        // and upstream now, on the connection that is already open.
        draft = options.draftId ? await unmakeDraft(options.draftId, account, provider) : undefined;
    } finally {
        await provider.close();
    }
    const draftRemoved = await removeSentDraft(draft);

    if (sent.appended) {
        logger.info(`sent ${sent.messageId} from ${account.title}, filed in ${sent.appended.path}`);
        // The copy is upstream; the container that shows it is one mirror pass away. Started rather
        // than awaited: reading the account is seconds of IMAP that has nothing to do with whether the
        // mail went.
        mirror ??= new MailMirror({ client: service.client, logger });
        void mirror.syncAccount(account.id).catch((error: unknown) => {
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

/** Refuses the send when any of these files is one the person pressing Send may not attach. */
async function checkAttachments(ids: string[], envelope: PluginRpcEnvelope): Promise<void> {
    for (const id of ids) {
        const holder = await service.client.getContainer(id).catch(() => undefined);
        if (holder && !(await mayAttach(holder, envelope))) {
            logger.warn(`refused attachment ${id}: not ${envelope.userId}'s to send from ${envelope.containerId}`);
            throw new RefusedAttachment("That attachment is not yours to send.");
        }
    }
}

/**
 * The body's HTML as the courier will hold it: in the request when it is small, as a file stored
 * under the draft when it is large or already one — a stored one checked now to be this draft's.
 */
async function outboundHtml(
    payload: SendPayload,
    draft: Container,
    envelope: PluginRpcEnvelope
): Promise<{ html: string | undefined; htmlBlobId: string | undefined }> {
    let html = typeof payload.html === "string" ? payload.html : undefined;
    let htmlBlobId = typeof payload.htmlBlobId === "string" && payload.htmlBlobId ? payload.htmlBlobId : undefined;
    if (htmlBlobId) {
        // Read now, so a body that is not this draft's ends here rather than in a retry.
        await storedHtml(htmlBlobId, draft.id, envelope);
    } else if (html !== undefined && html.length > HTML_IN_REQUEST) {
        // Kept out of the config, which every window holding the draft is sent on every change.
        const stored = await service.client.uploadBlob(draft.id, new TextEncoder().encode(html), {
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
 * **A person asked for this mail to be sent; from here it is this service's** (`courier.ts`).
 *
 * Everything that decides whether it *may* go is checked now, against the request the platform
 * authorised — the draft is in this account, every attachment is one this person may send, a stored
 * body is this draft's — so a refusal is said to the person pressing Send. Then the request is
 * recorded on the draft and answered; submitting, retrying and the tidying after are the courier's.
 */
async function acceptMail(
    envelope: PluginRpcEnvelope,
    account: Container,
    payload: SendPayload,
    draftId: string
): Promise<Record<string, unknown>> {
    const draft = await service.client.getContainer(draftId).catch(() => undefined);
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
    if ((await ancestorOfType(draft, "mail-account")).id !== account.id) {
        throw new Error("That draft is not in this account");
    }
    const to = (payload.to ?? []).filter((address) => typeof address === "string" && address.trim());
    if (to.length === 0) {
        throw new Error("This needs somebody to send it to.");
    }
    const inline = inlineParts(payload);
    const attachmentIds = (payload.attachmentIds ?? [])
        .filter((id) => typeof id === "string")
        .slice(0, MAX_ATTACHMENTS);
    await checkAttachments([...attachmentIds, ...inline.map((part) => part.id).slice(0, MAX_INLINE_PARTS)], envelope);
    const { html, htmlBlobId } = await outboundHtml(payload, draft, envelope);
    const settings = (account.config as Record<string, unknown> | null) ?? {};
    const from =
        typeof settings.address === "string" && settings.address ? settings.address : String(settings.username ?? "");
    await courier.accept(draft, {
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

/** Every mail draft on the platform, for {@link courier}'s sweep. */
async function* everyDraft(): AsyncIterable<Container> {
    yield* service.client.iterateByType("mail-draft");
}

const courier = new MailCourier({
    logger,
    key: token,
    getDraft: (draftId) => service.client.getContainer(draftId).catch(() => undefined),
    async writeSending(draftId: string, sending: MailSending | undefined) {
        // Over what the draft says *now*, and replacing `sending` whole, so a cleared error is cleared.
        // The desktop's `queuedAt` goes with the first write: the queue has delivered the request.
        const current = await service.client.getContainer(draftId);
        const rest = { ...configOf(current) };
        delete rest.sending;
        delete rest.queuedAt;
        await service.client.updateContainer(draftId, { config: sending ? { ...rest, sending } : rest });
    },
    listDrafts: everyDraft,
    async submit(draft, request, submitted, signal) {
        const account = await service.client.getContainer(request.accountId);
        // As the person who pressed Send: their right to each file is checked again on every attempt,
        // so one taken away while the mail waited is not sent on their behalf afterwards.
        const asked = { containerId: account.id, userId: request.requestedBy } as PluginRpcEnvelope;
        const html = request.htmlBlobId ? await storedHtml(request.htmlBlobId, draft.id, asked) : request.html;
        const attachments = [
            ...(await readAttachments(request.attachmentIds, asked)),
            ...(await readAttachments(
                request.inline.map((part) => part.id),
                asked,
                new Map(request.inline.map((part) => [part.id, part.cid])),
                MAX_INLINE_PARTS
            ))
        ];
        await submitMail(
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
    },
    async finish(draft, request) {
        // Normally done inside `submit`, on the connection that sent it; this is for a draft marked
        // sent by a run that stopped before the tidying.
        const current = await service.client.getContainer(draft.id).catch(() => undefined);
        if (!current || current.deletedAt) {
            return;
        }
        const account = await service.client.getContainer(request.accountId);
        const secrets = await service.client.getSecrets(account.id);
        const provider = new ImapMailProvider(readSettings(configOf(account), secrets));
        let unmade: Container | undefined;
        try {
            unmade = await unmakeDraft(draft.id, account, provider);
        } finally {
            await provider.close();
        }
        await removeSentDraft(unmade);
    }
});

const service = definePluginService({
    baseUrl,
    token,
    pluginId: "dev.note.mail",
    logger,
    onReady: async (identity, client) => {
        // Runs on every successful handshake, reconnects included — which is the point: a service that
        // was disconnected missed events, so it reconciles from what is in the tree rather than
        // assuming it is up to date.
        logger.info(`connected to the platform as ${identity.pluginId}`);
        mirror ??= new MailMirror({ client, logger });
        await mirror.syncAll();
    },
    onContainerChanged: async (event, client) => {
        mirror ??= new MailMirror({ client, logger });
        // An unsent mail appearing or leaving, wherever in the account it is: the drafts folder lists
        // every one of them, and it is kept by these events rather than by a walk (`drafts.ts`).
        await mirror.drafts.follow(event);

        // A draft sent or thrown away here is taken out of the server's drafts mailbox too (ADR 0164).
        if (event.change === "deleted") {
            const gone = await client.getContainer(event.containerId).catch(() => undefined);
            if (gone?.type === "mail-draft") {
                await mirror.discardDraft(gone).catch((error: unknown) => {
                    logger.warn(`could not remove the draft ${gone.id} from the server`, error);
                });
            }
            return;
        }

        // An account that was just created or reconfigured is worth reading immediately: the person
        // who typed the password is watching the sidebar for a folder to appear.
        if (event.change !== "created" && event.change !== "updated") {
            return;
        }
        const container = await client.getContainer(event.containerId).catch(() => undefined);
        if (container?.type === "mail-account") {
            await mirror.syncAccount(container.id);
        }
    }
});

const identity = await service.start();
logger.info(`mirroring ${identity.containerTypes.join(", ")}`);

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

/**
 * The remote image addresses a message's own HTML actually contains.
 *
 * This is the allowlist `loadImages` intersects a request against, and the reason it is read from the
 * stored blob rather than taken from the caller is spelled out there: the request payload is the
 * browser's, and a plugin service that fetches whatever it is handed is an SSRF.
 *
 * Matched with a regular expression rather than parsed. That is deliberate and it is safe *because of
 * what this set is used for*: it only ever narrows. A pattern that misses an address means one image
 * does not load — a cosmetic failure the reader can see — where a parser bug in the other direction
 * would mean fetching something the sender never wrote. There is no DOM in this process to parse it
 * with anyway, and a dependency for one regex would be a dependency in an SSRF guard's path.
 *
 * A message with no stored HTML has no remote images: a plain-text mail cannot carry one.
 */
async function remoteImagesOf(container: Container): Promise<Set<string>> {
    const htmlBlobId = configOf(container).htmlBlobId;
    if (typeof htmlBlobId !== "string" || htmlBlobId.length === 0) {
        return new Set();
    }
    let html: string;
    try {
        html = new TextDecoder().decode(await service.client.readBlob(htmlBlobId, container.id));
    } catch (error) {
        logger.warn(`could not read the stored html of ${container.id}`, error);
        return new Set();
    }

    const found = new Set<string>();
    // `src` on an `<img>`, in either quoting style. `srcset` is not read: the sanitiser in the browser
    // does not honour it either, so an address that only appears there is one nothing would draw.
    const pattern = /<img\b[^>]*?\bsrc\s*=\s*("([^"]*)"|'([^']*)')/gi;
    for (const match of html.matchAll(pattern)) {
        const raw = (match[2] ?? match[3] ?? "").trim();
        // The same normalisation the browser-side sanitiser applies, so the two sets are keyed alike:
        // a protocol-relative address is https, and anything else remote is already absolute.
        const url = raw.startsWith("//") ? `https:${raw}` : raw;
        if (/^https?:\/\//i.test(url)) {
            found.add(url);
        }
    }
    return found;
}

/**
 * The first container at or above `from` of the given type — the folder a message is in, the account
 * that folder belongs to.
 *
 * Walked rather than counted, because the depth is not fixed: a mail sits directly in its folder until
 * somebody replies to it, and inside a thread afterwards (`mirror.ts`). Both shapes are in every
 * mailbox at once, so a fixed number of steps up is wrong for one of them.
 */
async function ancestorOfType(from: Container, type: string): Promise<Container> {
    let current: Container | undefined = from;
    for (let step = 0; step < 6 && current; step += 1) {
        if (current.type === type) {
            return current;
        }
        current = current.parentId ? await service.client.getContainer(current.parentId) : undefined;
    }
    throw new Error(`That container is not inside a ${type}`);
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
    draftId: unknown,
    account: Container,
    provider: ImapMailProvider
): Promise<Container | undefined> {
    if (typeof draftId !== "string" || !draftId) {
        return undefined;
    }
    let draft: Container;
    try {
        draft = await service.client.getContainer(draftId);
        if (draft.type !== "mail-draft") {
            return undefined;
        }
        if ((await ancestorOfType(draft, "mail-account")).id !== account.id) {
            throw new Error("That draft is not in this account");
        }
    } catch (error) {
        logger.warn(`could not remove the sent draft ${draftId} from the server`, error);
        return undefined;
    }
    try {
        mirror ??= new MailMirror({ client: service.client, logger });
        if (await mirror.removeDraftWith(provider, account.id, draft)) {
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
async function removeSentDraft(draft: Container | undefined): Promise<boolean> {
    if (!draft) {
        return false;
    }
    try {
        await service.client.deleteContainer(draft.id);
        return true;
    } catch (error) {
        logger.warn(`sent a mail but could not delete its draft ${draft.id}`, error);
        return false;
    }
}

/**
 * The container of the copy a mail we sent left in `Sent`, found by its `Message-ID`.
 *
 * The id is ours — `ImapMailProvider.send` mints it precisely so that the mirror can recognise the
 * mail when it reads it back — and the mirror writes it into every message's config, so this is an
 * exact match rather than a guess at a subject. What it is *for* is the guest list on an event: a row
 * that says an invitation went at 09:12 should open the invitation, not merely assert it.
 *
 * Two levels: the conversation the copy was filed into (ADR 0027), and the folder itself for a mail
 * mirrored before that and not yet repaired. Bounded, because the mirror keeps a window of a folder's
 * history and not the whole of it — past that, "not found" is the truthful answer and costs a link,
 * never the send.
 */
async function sentCopy(accountId: string, messageId: string): Promise<string | undefined> {
    for await (const folder of service.client.iterateChildren(accountId)) {
        if (folder.type !== "mail-folder" || configOf(folder).role !== "sent") {
            continue;
        }
        let seen = 0;
        for await (const child of service.client.iterateChildren(folder.id)) {
            if (configOf(child).messageId === messageId) {
                return child.id;
            }
            if (child.type === "mail-thread") {
                for await (const message of service.client.iterateChildren(child.id)) {
                    if (configOf(message).messageId === messageId) {
                        return message.id;
                    }
                }
            }
            if ((seen += 1) >= 500) {
                return undefined;
            }
        }
    }
    return undefined;
}

/**
 * How many messages of one thread its projection includes. A conversation that has gone on longer
 * than this is one the shared character budget would have cut anyway; saying so is better than
 * stopping mid-sentence.
 */
const maxThreadMessages = 50;

/**
 * Who sent one message of a thread, and when — the line a reader needs and a **drafter** needs more.
 *
 * A `mail-message` is `document@1`, so the platform reads its body directly and never asks this
 * service about it; the headers live in `container.config` and were therefore in nothing anybody
 * could read. That is fine for "what does this thread say" and wrong for the one job §8 gives the
 * assistant here: asked to reply to a mail on 2026-08-24 it wrote a good draft and left the To field
 * empty, because there was no address anywhere in what it had been shown.
 *
 * A thread is the only place this can be added — it is the one part of mail whose text this service
 * composes — and it is also the place a reply is written, so it is the right one.
 */
function header(container: Container): string {
    const raw = (container.config ?? {}) as Record<string, unknown>;
    const line = (key: string): string => (typeof raw[key] === "string" ? (raw[key] as string) : "");
    const to = Array.isArray(raw.to) ? raw.to.filter((entry): entry is string => typeof entry === "string") : [];
    const name = line("fromName");
    const from = line("from");
    const parts: string[] = [];
    if (from || name) {
        parts.push(`From: ${name && from ? `${name} <${from}>` : name || from}`);
    }
    if (to.length > 0) {
        parts.push(`To: ${to.join(", ")}`);
    }
    if (line("date")) {
        parts.push(`Date: ${line("date")}`);
    }
    return parts.join("\n");
}

/**
 * The inbound half (ADR 0010): what the platform forwards when somebody presses Send.
 *
 * Sending is a **platform action**, not something the agent can reach: there is no send tool and no
 * capability that wraps this, so the only path to it starts at a button a person pressed (§8, §7.6).
 */
const rpc = serveRpc({
    token,
    port,
    logger,
    handlers: {
        /**
         * A thread's text (ADR 0036): every message in it, in order, one after another.
         *
         * This is the projection the M7 promise was about — "the agent can read a thread and draft a
         * reply" — and it is composed rather than stored. Each message is a `document@1` container the
         * *platform* can read by itself, so what this adds is the one thing the platform cannot know:
         * that these particular children are a conversation, and in what order they were said.
         *
         * The ticket is passed on every read, which is what keeps a thread of four hundred messages
         * inside the same character budget as anything else rather than being a way around it.
         */
        [toTextAction]: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { ticket?: string };
            const parts: string[] = [];
            let count = 0;
            for await (const child of service.client.iterateChildren(envelope.containerId, { limit: 100 })) {
                if (count >= maxThreadMessages) {
                    parts.push("[…more messages in this thread, not shown]");
                    break;
                }
                count += 1;
                const body = await service.client
                    .getContainerText(child.id, payload.ticket)
                    .then((answer) => answer.text)
                    .catch(() => "");
                parts.push(
                    [`## ${child.title || "(no subject)"}`, header(child), body.trim()].filter(Boolean).join("\n\n")
                );
            }
            return { text: parts.join("\n\n") };
        },
        /**
         * `SEARCH` on the mail server, past what has been mirrored (ADR 0062).
         *
         * The half of "search my mail" the platform's index cannot answer: the mirror keeps the most
         * recent `recent` per folder on purpose, so a mail from March is upstream and nowhere else.
         *
         * Called on an **account** or on a **folder** — the panel is per container, so which one it is
         * decides how wide the search goes. A folder narrows it to that mailbox; an account walks the
         * useful ones in a useful order and stops when it has enough (`imap.ts`).
         *
         * No body comes back, deliberately. A snippet is built from the subject where the words are in
         * it, and left empty where they are not: fetching the source of every candidate to quote from
         * is what turns one search into megabytes over somebody else's connection. The body arrives
         * when the mail is mirrored, and from then on it is in the index like everything else.
         */
        [searchAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readSearchInput(envelope);
            const { account, folderPath } = await accountFor(envelope.containerId, envelope.containerType);
            const secrets = await service.client.getSecrets(account.id);
            const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
            const provider = new ImapMailProvider(settings);
            provider.log = (message, error) => logger.warn(message, error);
            try {
                const found = await provider.search(input.q, {
                    limit: input.limit,
                    ...(folderPath ? { folder: folderPath } : {})
                });
                return {
                    hits: found.map((hit) => ({
                        // Mailbox and uid: the pair that identifies a message on an IMAP server, and
                        // the pair the mirror needs handed back to fetch it.
                        id: `${hit.path}:${hit.uid}`,
                        title: hit.subject,
                        snippet: markSubject(hit.subject, input.q),
                        by: hit.from,
                        // The address, so the row draws the same face the mailbox draws. See
                        // `upstreamHitSchema.byId`.
                        ...(hit.fromAddress ? { byId: hit.fromAddress } : {}),
                        at: hit.date,
                        /**
                         * The `Message-ID` rides along so the client can tell that one of these is a
                         * mail it already holds (ADR 0062's `already`). It costs nothing — the
                         * envelope this hit was built from carries it — and it is the only identifier
                         * the two sides share: a mirrored mail's container knows its `Message-ID` and
                         * does not know which mailbox it was found in. The mirror reads `path` and
                         * `uid` and ignores this.
                         */
                        locator: { path: hit.path, uid: hit.uid, messageId: hit.messageId }
                    })),
                    // The walk stops when it has enough, so a full page always means "and probably
                    // more" rather than "that is all there is".
                    truncated: found.length >= input.limit
                };
            } finally {
                await provider.close();
            }
        },

        /**
         * Mirror-on-demand: one message, fetched and filed because somebody clicked it (ADR 0062).
         *
         * Through the same writer the poll uses (`MailMirror.storeOne`), so a mail filed by clicking a
         * search result is the same container as the same mail filed by the timer — threaded into the
         * conversation it belongs to, linked from the folder it arrived in, attachments and all.
         *
         * Idempotent: a hit for a mail that is already here resolves to the container that already
         * exists rather than making a second one.
         */
        [mirrorAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readMirrorInput(envelope);
            const locator = (input.locator ?? {}) as { path?: unknown; uid?: unknown };
            const path = typeof locator.path === "string" ? locator.path : undefined;
            const uid = typeof locator.uid === "number" ? locator.uid : undefined;
            if (!path || uid === undefined) {
                throw new Error("A mail can only be mirrored by mailbox and uid");
            }
            const { account } = await accountFor(envelope.containerId, envelope.containerType);
            mirror ??= new MailMirror({ client: service.client, logger });
            const containerId = await mirror.storeOne(account.id, path, uid);
            // Absent means it has gone upstream since the search — deleted, moved, or a mailbox whose
            // validity was reset. The platform turns that into "no longer available", which is what
            // the person who clicked needs to be told.
            return containerId ? { containerId } : {};
        },

        /**
         * Sends a new mail, or a reply when the envelope names the message it answers.
         *
         * With a draft — which is every mail the composer sends — the request is accepted and answered
         * at once, and {@link courier} sends it ({@link acceptMail}). Without one it is sent while the
         * caller waits, as it always was.
         */
        send: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as SendPayload;
            // The container the action is *about* is the account, and the platform has already
            // checked that this user may edit it. Resolving the settings here rather than trusting
            // anything in the payload is what stops a crafted call from sending through somebody
            // else's server.
            const account = await service.client.getContainer(envelope.containerId);
            if (account.type !== "mail-account") {
                throw new Error("send must be called on a mail account");
            }
            if (typeof payload.draftId === "string" && payload.draftId) {
                return acceptMail(envelope, account, payload, payload.draftId);
            }
            const inline = inlineParts(payload);
            const html = typeof payload.html === "string" ? payload.html : undefined;
            const attachments = [
                ...(await readAttachments(payload.attachmentIds ?? [], envelope)),
                ...(await readAttachments(
                    inline.map((part) => part.id),
                    envelope,
                    new Map(inline.map((part) => [part.id, part.cid])),
                    MAX_INLINE_PARTS
                ))
            ];
            const sent = await submitMail(account, {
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
        },

        /**
         * Takes back a mail the courier is holding — waiting to try again, or not yet started — and
         * makes it an ordinary draft. Refused while it is in the middle of being submitted.
         */
        cancelSend: async (envelope: PluginRpcEnvelope) => {
            const draft = await service.client.getContainer(envelope.containerId);
            if (draft.type !== "mail-draft") {
                throw new Error("cancelSend must be called on a mail draft");
            }
            return { cancelled: await courier.cancel(draft.id) };
        },

        /**
         * An invitation, as iMIP (RFC 6047, §7.9): the same send, with the calendar's own iCalendar
         * carried beside the words.
         *
         * A separate handler rather than a flag on `send`, because the two are different acts with
         * different rules — a mail is what a person wrote, an invitation is generated from an event
         * and must never be editable text on its way out. It shares everything below the composition:
         * the account's own settings, the same SMTP, the same copy filed in `Sent`.
         */
        sendInvitation: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as {
                to?: string[];
                subject?: string;
                markdown?: string;
                ics?: string;
                method?: string;
                fromName?: unknown;
            };
            const account = await service.client.getContainer(envelope.containerId);
            if (account.type !== "mail-account") {
                throw new Error("sendInvitation must be called on a mail account");
            }
            const to = (payload.to ?? []).filter((address) => address.includes("@"));
            if (to.length === 0) {
                throw new Error("An invitation needs somebody to go to");
            }
            if (!payload.ics?.includes("BEGIN:VCALENDAR")) {
                throw new Error("An invitation needs its iCalendar");
            }

            const secrets = await service.client.getSecrets(account.id);
            const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
            const provider = new ImapMailProvider(settings);
            let sent;
            try {
                sent = await provider.send({
                    to,
                    cc: [],
                    subject: payload.subject ?? "Invitation",
                    markdown: payload.markdown ?? "",
                    // The `method=` parameter of the `text/calendar` part, which is what tells the
                    // far end's client whether this is a request, an answer to one, or a
                    // cancellation (RFC 6047). It must match the `METHOD` inside the iCalendar.
                    invitation: { method: methodOf(payload.method), ics: payload.ics },
                    fromName: senderName(payload.fromName)
                });
            } finally {
                await provider.close();
            }
            logger.info(`invited ${to.join(", ")} from ${account.title} (${sent.messageId})`);
            // **Awaited**, unlike an ordinary send. The guest list is about to say "Invited at 09:12"
            // and offer to open what was sent, and it can only do that if the copy in `Sent` is a
            // container by the time this answers. A few seconds on a button somebody pressed once,
            // for a row that would otherwise be a claim with nothing behind it.
            mirror ??= new MailMirror({ client: service.client, logger });
            let containerId: string | undefined;
            try {
                await mirror.syncAccount(account.id);
                containerId = await sentCopy(account.id, sent.messageId);
            } catch (error) {
                // The mail has gone. A mirror pass that failed is a message that appears a minute
                // later, not an invitation that did not happen.
                logger.warn(`could not mirror ${account.title} after inviting`, error);
            }
            return { sent: true, filed: Boolean(sent.appended), ...(containerId ? { containerId } : {}) };
        },

        /**
         * Who this mailbox has corresponded with (§7.9), for the contact picker.
         *
         * Reading only — it walks containers this service already wrote and talks to no mail server —
         * and scoped to the one account the caller named, which the platform has already checked this
         * user may read.
         */
        contacts: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { query?: string; limit?: number };
            const account = await service.client.getContainer(envelope.containerId);
            if (account.type !== "mail-account") {
                throw new Error("contacts must be called on a mail account");
            }
            // Up to the composer's whole book (`src/lib/address-book.ts`), which it searches itself.
            const limit = Math.min(Math.max(payload.limit ?? 8, 1), 500);
            const answer = await searchContacts(service.client, account, payload.query ?? "", limit);
            if (answer.capped) {
                logger.warn(`the address book of ${account.title} stopped at its cap; older mail was not read`);
            }
            return { contacts: answer.contacts };
        },

        /**
         * The remote images of one message, fetched **here** because the browser must not (D4).
         *
         * A remote image in a mail is a read receipt: requesting it tells the sender that the mail was
         * opened, when, and from which address. The reader holds them back until a person asks, and
         * this is what "asking" does — the fetch happens from the server, so what the far end learns
         * is that some server somewhere pulled an image, with no cookie, no referrer and no user
         * agent's worth of fingerprint.
         *
         * What comes back is blob ids, not bytes: the image is stored against the message like every
         * other byte in this product, marked unsafe like anything nobody chose to receive, and the
         * reader inlines it from there.
         */
        loadImages: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { urls?: string[] };
            const container = await service.client.getContainer(envelope.containerId);
            if (container.type !== "mail-message") {
                throw new Error("loadImages must be called on a mail message");
            }

            // **The message decides which addresses exist; the request only chooses among them.**
            //
            // This used to take `payload.urls` at its word, and `payload` is whatever the browser
            // sent — the platform types it `unknown` and forwards it verbatim, because what a
            // plugin's arguments mean is the plugin's business. So "load this mail's images" was in
            // fact "make the mail service, which runs inside the deployment's network, issue a GET to
            // any address you name". That is an SSRF with a plugin service as the deputy, available
            // to any approved account with a mailbox of its own.
            //
            // So the candidate set is read back out of the message's own stored HTML, and the
            // requested list is intersected with it rather than trusted. An address the sender never
            // wrote is not an address this will fetch, whatever the caller says.
            const declared = await remoteImagesOf(container);
            const asked = (payload.urls ?? []).filter((url) => /^https?:\/\//i.test(url));
            // Bounded on purpose: a mail with two hundred tracking pixels must not become two hundred
            // outbound requests because somebody clicked once.
            const urls = (asked.length > 0 ? asked.filter((url) => declared.has(url)) : [...declared]).slice(
                0,
                MAX_IMAGES
            );
            if (asked.length > urls.length) {
                logger.warn(
                    `ignored ${asked.length - urls.length} image address(es) that ${container.id} does not contain`
                );
            }
            const images: { url: string; blobId: string; containerId: string }[] = [];

            // What this message already has. A second reading of the same mail must not be a second
            // request to the sender's server: the first one is the read receipt, and every one after
            // it says "opened again, at this time" just as loudly.
            const stored = new Map<string, { blobId: string; containerId: string }>();
            for await (const child of service.client.iterateChildren(container.id)) {
                const config = (child.config as Record<string, unknown> | null) ?? {};
                if (typeof config.remoteUrl === "string" && typeof config.blobId === "string") {
                    stored.set(config.remoteUrl, { blobId: config.blobId, containerId: child.id });
                }
            }

            for (const url of urls) {
                const already = stored.get(url);
                if (already) {
                    images.push({ url, ...already });
                    continue;
                }
                try {
                    // `safePublicFetch`, not `fetch`: a public address only, checked against what the
                    // hostname *resolves to* rather than how it is spelled, and re-checked on every
                    // redirect hop — a public host answering `302 http://169.254.169.254/` is
                    // otherwise all it takes to undo the check on the first one.
                    const response = await safePublicFetch(url, {
                        // Nothing that identifies the reader. A mail client that sends its user agent
                        // and a referrer here has told the sender most of what the pixel was for.
                        headers: { accept: "image/*" },
                        referrer: "",
                        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS)
                    });
                    const type = response.headers.get("content-type") ?? "application/octet-stream";
                    if (!response.ok || !type.startsWith("image/")) {
                        continue;
                    }
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    if (bytes.byteLength > MAX_IMAGE_BYTES) {
                        continue;
                    }
                    // A container of its own, exactly like an attachment (§7.6). Once these bytes have
                    // been fetched they are *ours*: stored where every other byte in this product is
                    // stored, permissioned like the message they belong to, and — the point — never
                    // asked of the sender again. `remoteUrl` is what makes that reusable, and is how
                    // the reader knows this file is a picture from the body rather than an enclosure.
                    const file = await service.client.createContainer({
                        type: "file",
                        parentId: container.id,
                        title: imageNameFrom(url, type)
                    });
                    const blob = await service.client.uploadBlob(file.id, bytes, {
                        contentType: type,
                        safety: "unsafe"
                    });
                    await service.client.updateContainer(file.id, {
                        config: {
                            blobId: blob.id,
                            filename: imageNameFrom(url, type),
                            contentType: type,
                            size: bytes.byteLength,
                            remoteUrl: url
                        }
                    });
                    images.push({ url, blobId: blob.id, containerId: file.id });
                } catch (error) {
                    // One image that will not load is one image that will not load. The rest of the
                    // mail is worth showing, and a dead URL in a mail from 2019 is the normal case.
                    logger.warn(`could not fetch a remote image for ${container.id}`, error);
                }
            }

            // The decision itself, recorded on the message: somebody looked at this mail and said its
            // pictures were worth loading. The stored files are what the reader draws from, and this is
            // what says the question was asked and answered — including for the images that failed,
            // which must not turn into a bar that reappears for ever.
            if (images.length > 0) {
                const config = (container.config as Record<string, unknown> | null) ?? {};
                await service.client.updateContainer(container.id, {
                    config: { ...config, imagesLoaded: true }
                });
            }
            return { images };
        },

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
        read: async (envelope: PluginRpcEnvelope) => {
            const target = await service.client.getContainer(envelope.containerId);
            if (target.type !== "mail-message" && target.type !== "mail-thread") {
                throw new Error("read must be called on a message or a thread");
            }

            const messages: Container[] = [];
            if (target.type === "mail-message") {
                messages.push(target);
            } else {
                for await (const child of service.client.iterateChildren(target.id)) {
                    if (child.type === "mail-message") {
                        messages.push(child);
                    }
                }
            }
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
             * Grouped by the folder each message came *from*, which is not the folder it sits in.
             *
             * A conversation is account-wide (ADR 0027): the reply you sent is filed by the server in
             * `Sent` and lives here inside the thread in `INBOX`, so its uid belongs to a mailbox its
             * parent knows nothing about. Marking it read against the thread's folder would `STORE`
             * that uid in `INBOX` — flagging whichever unrelated mail happens to hold it.
             *
             * The path each message was mirrored from is on the message. The folder above is the
             * fallback for anything mirrored before it was.
             */
            const folder = await ancestorOfType(target, "mail-folder");
            const fallback = configOf(folder).path;
            const byPath = new Map<string, number[]>();
            const upstream: Container[] = [];
            for (const message of flagged) {
                const path = configOf(message).path ?? fallback;
                if (typeof path !== "string" || !path) {
                    continue;
                }
                byPath.set(path, [...(byPath.get(path) ?? []), configOf(message).uid as number]);
                upstream.push(message);
            }
            if (byPath.size === 0) {
                throw new Error("That folder has no upstream path");
            }

            const account = await ancestorOfType(folder, "mail-account");
            const secrets = await service.client.getSecrets(account.id);
            const settings = readSettings(configOf(account), secrets);
            const provider = new ImapMailProvider(settings);
            try {
                for (const [path, uids] of byPath) {
                    await provider.markSeen(path, uids);
                }
            } finally {
                await provider.close();
            }

            // Only the ones the server was actually told about: a mail we call read and the server
            // still calls new is the one state nothing will ever correct, because nothing will ever
            // tell us about it again.
            const touched = new Set<string>();
            for (const message of upstream) {
                await service.client.updateContainer(message.id, {
                    config: { ...configOf(message), seen: true }
                });
                if (message.parentId) {
                    touched.add(message.parentId);
                }
            }
            // The row each conversation draws goes with it (ADR 0027): a folder listing reads
            // `summary.unread` rather than counting, so a thread whose last unread mail has just been
            // read here would otherwise stay bold in the list beside it.
            for (const threadId of touched) {
                const thread = await service.client.getContainer(threadId).catch(() => undefined);
                if (thread?.type !== "mail-thread") {
                    continue;
                }
                const children: Container[] = [];
                for await (const child of service.client.iterateChildren(threadId)) {
                    children.push(child);
                }
                const summary = summarise(children);
                await service.client.updateContainer(threadId, {
                    config: withSummary(thread, summary),
                    ...threadDates(summary)
                });
            }
            logger.info(`marked ${upstream.length} message(s) read in ${[...byPath.keys()].join(", ")}`);
            return { read: upstream.length };
        },

        /**
         * "Import everything", on an account or on one of its folders (ADR 0027).
         *
         * Answered straight away: the import outlives the request, and what the person watches is
         * their mail arriving. It walks backwards from what is already here, a page every couple of
         * seconds, and it can be stopped — see `stopImport`.
         *
         * There is no notification at the end of it (ADR 0053): the folders filling in are container
         * updates the browser is already subscribed to, and "your mail finished importing" is exactly
         * the sort of unasked-for line that decision is about.
         */
        importHistory: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            if (!accountId) {
                throw new Error("That container is not inside a mail account");
            }
            const account = await service.client.getContainer(accountId);
            if (imports.isRunning(accountId)) {
                return { message: `${account.title} is already being imported` };
            }
            startImport(account);
            return { message: `Importing ${account.title} — this runs in the background` };
        },

        /**
         * "Stop" — at the next pause, not mid-page.
         *
         * Nothing in an import is a transaction, so between pages is the only harmless place to give
         * up. What arrived stays, and starting again carries on from the cursor rather than from the
         * beginning.
         */
        stopImport: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            const stopped = accountId ? imports.cancel(accountId) : false;
            return { stopped, message: stopped ? "Stopping after the page in flight" : "Nothing is being imported" };
        },

        /** "Check for new mail now", from the folder view's refresh button. */
        refresh: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            // A folder's account is what actually gets read: IMAP connections are per account, and
            // one folder's worth of work is not worth a second connection.
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            if (accountId) {
                mirror ??= new MailMirror({ client: service.client, logger });
                await mirror.syncAccount(accountId);
            }
            return { refreshed: true };
        },

        /**
         * The composer's copy of a draft, saved into the server's drafts mailbox (ADR 0164).
         *
         * Called on the account, which is what the platform has checked this person may edit — so the
         * draft named in the payload has to be inside it, or a crafted call could save somebody else's
         * draft through this account.
         */
        saveDraft: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { draftId?: unknown; markdown?: unknown; fromName?: unknown };
            if (typeof payload.draftId !== "string" || typeof payload.markdown !== "string") {
                throw new Error("saveDraft needs a draft and its text");
            }
            const draft = await service.client.getContainer(payload.draftId);
            const account = await ancestorOfType(draft, "mail-account");
            if (account.id !== envelope.containerId) {
                throw new Error("That draft is not in this account");
            }
            mirror ??= new MailMirror({ client: service.client, logger });
            return await mirror.saveDraft(account.id, draft.id, payload.markdown, senderName(payload.fromName));
        },

        /**
         * Delete: to Trash, or for good when it is already there (ADR 0164) — and for good only when the
         * person asking owns the account (ADR 0164).
         */
        trash: (envelope: PluginRpcEnvelope) => moveMail(envelope, "trash"),
        /** Junk: into the account's Junk folder. */
        junk: (envelope: PluginRpcEnvelope) => moveMail(envelope, "junk"),
        /** Not junk: out of Junk, back to the Inbox. */
        notJunk: (envelope: PluginRpcEnvelope) => moveMail(envelope, "inbox"),

        /** Empty Trash, or Junk: everything in it deleted from the server for good; the owner's alone (ADR 0164). */
        emptyFolder: async (envelope: PluginRpcEnvelope) => {
            const folder = await service.client.getContainer(envelope.containerId);
            if (folder.type !== "mail-folder") {
                throw new Error("Only a folder can be emptied");
            }
            const account = await ancestorOfType(folder, "mail-account");
            mirror ??= new MailMirror({ client: service.client, logger });
            logger.info(`emptying ${folder.title} in ${account.title}`, {
                accountId: account.id,
                userId: envelope.userId
            });
            return { emptied: await mirror.emptyMailbox(account.id, folder, envelope.userId) };
        }
    }
});

await rpc.listening;
logger.info(`listening for platform calls on ${port}`);

/**
 * Starts the whole-history import for one account, unless one is already running (ADR 0027).
 *
 * The same function behind the menu item and behind the automatic pass, so an account with the
 * setting on and an account somebody asked about are doing exactly the same thing — and asking for
 * one that is already running is a no-op rather than a second walk of the same mailbox.
 */
function startImport(account: Container): void {
    const running = (mirror ??= new MailMirror({ client: service.client, logger }));
    void imports
        .start(account.id, (job) => running.importHistory(account.id, job))
        .then((report) => {
            // Silent when there was nothing to do. This runs every tick, and an account whose import
            // has finished — or whose one broken folder keeps `complete` false — must not write a
            // line a minute for the rest of the service's life.
            if (report.stored === 0 && !report.cancelled) {
                return;
            }
            logger.info(
                `${report.cancelled ? "stopped importing" : "imported"} ${account.title}: ${report.stored} mails` +
                    (report.complete ? ", back to the first message in every folder" : "")
            );
        })
        .catch((error: unknown) => {
            logger.warn(`could not import the history of ${account.title}`, error);
        });
}

/**
 * Whether this account wants its whole history here (ADR 0027).
 *
 * On by default, which is the one place this plugin departs from "nothing bulk-loads": the mirror
 * still *polls* a window and no more, and the import is a separate, paced, resumable walk that a
 * person can turn off per account. Absent means on, so an account added before the setting existed
 * gets its mail too.
 */
function wantsImport(account: Container): boolean {
    return ((account.config as Record<string, unknown> | null) ?? {}).importHistory !== false;
}

/**
 * The tick: the ordinary pass, then whatever import is owed.
 *
 * The import is started *after* the pass rather than beside it so that a folder's window is mirrored
 * before anything walks below it — the import's cursor is derived from the oldest mail already here,
 * and starting both at once on a brand new account would derive it from an empty folder.
 */
async function tick(): Promise<void> {
    const running = (mirror ??= new MailMirror({ client: service.client, logger }));
    await running.syncAll();
    for await (const account of service.client.iterateByType("mail-account")) {
        if (wantsImport(account) && !imports.isRunning(account.id)) {
            startImport(account);
        }
    }
}

const timer = setInterval(() => {
    void tick().catch((error: unknown) => {
        logger.warn("a scheduled mirror pass failed", error);
    });
}, pollMs);

/**
 * Mail the courier holds, picked up after a restart and checked again on a timer — a send accepted
 * by a process that stopped before it went, or one whose retry timer died with it.
 */
const courierMs = Number(process.env.MAIL_COURIER_MS ?? 60_000);
function sweepDrafts(): void {
    void courier.sweep().catch((error: unknown) => logger.warn("could not look for unsent mail", error));
}
setTimeout(sweepDrafts, 5_000).unref();
const courierTimer = setInterval(sweepDrafts, courierMs);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        clearInterval(timer);
        clearInterval(courierTimer);
        courier.close();
        // An import outlives the request that started it; without this the process waits for one that
        // may have an hour left. What it stored stays stored, and it resumes from its cursor.
        imports.cancelAll();
        void rpc.close();
        service.stop();
    });
}
