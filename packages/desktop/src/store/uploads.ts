import { createHash, randomUUID } from "node:crypto";
import { url, type Blob, type BlobSafety, type CreateUploadRequest, type UploadTicket } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { Outbox } from "./outbox.js";
import type { LocalStore } from "./store.js";

/**
 * A file taken by this machine at once, and carried to the server afterwards (ADR 0227).
 *
 * The upload protocol is two calls (ADR 0005): a ticket, then the bytes. In a browser both go to the
 * server and the picture is "uploading" for as long as the network takes. Here the window's `PUT` is
 * answered by **this** process the moment the bytes arrive: they are written into the copy under the
 * URL they will be read back from — `/api/blobs/<id>/content?containerId=<id>`, which the copy already
 * serves ahead of the network because a blob's bytes never change — and the same `PUT` goes into the
 * outbox, which delivers it when it can. A picture pasted into a page is therefore drawn from this
 * machine before the server has seen a byte of it, a restart does not lose it, and a machine with no
 * network takes it just the same.
 *
 * ### The id
 *
 * The ticket is asked of the server when there is one, because the server decides quota and access
 * and should be the one to refuse — and because the id it answers with is valid on every server
 * version. With no server the id is decided **here**, written into the queued ticket, and honoured by
 * the platform as the row's id or as an alias of the row that already holds those bytes
 * (`CreateUploadRequest.id`). Either way it is handed to the window at once, and is in a container's
 * config before the bytes have left.
 *
 * ### What has to wait
 *
 * A pointer may go ahead of its bytes — a container's config naming the blob is just a row, and
 * another device that reads it early sees a file still on its way. An **action on the bytes** may not:
 * a chat message carrying the file, a mail with it attached, a render of the container holding it.
 * Those are made by a service on the server, which reads the bytes there. So a call that names a
 * blob still in the queue — by its id, or by the container it was stored through — waits until the
 * outbox has delivered it ({@link namedIn}, {@link deliver}), and with no server it is queued behind
 * it, which the outbox's order already guarantees.
 */

/** What the queued `PUT` carries instead of the bytes: where in the copy they are kept. */
export interface StoredBody {
    storedBody: string;
    contentType: string;
}

/** Whether an outbox payload is a file's bytes kept in the copy rather than a JSON body. */
export function isStoredBody(payload: unknown): payload is StoredBody {
    return (
        typeof payload === "object" &&
        payload !== null &&
        typeof (payload as StoredBody).storedBody === "string" &&
        typeof (payload as StoredBody).contentType === "string"
    );
}

/** Where the window reads a blob's bytes from, and so where this machine keeps them. */
export function contentPath(blobId: string, containerId: string): string {
    return url("blobContent", { id: blobId }, { containerId });
}

/** Where the window reads a blob's row from, answered from the copy while it is on its way. */
export function rowPath(blobId: string, containerId: string): string {
    return url("blob", { id: blobId }, { containerId });
}

/** One upload still in the outbox, as {@link LocalUploads.waiting} reports it. */
export interface WaitingUpload {
    /** The outbox item that carries the bytes. */
    id: string;
    blobId: string;
    containerId: string;
    failed: boolean;
}

/** `PUT /api/blobs/<id>/content?containerId=<id>`, read back into its two ids. */
export function uploadTarget(path: string): { blobId: string; containerId: string } | undefined {
    const parsed = new URL(path, "http://local");
    const blobId = /^\/api\/blobs\/([0-9a-fA-F-]{36})\/content$/.exec(parsed.pathname)?.[1];
    const containerId = parsed.searchParams.get("containerId");
    return blobId && containerId ? { blobId, containerId } : undefined;
}

/** What a ticket said that the bytes cannot: whether a person chose them, and in what role. */
interface Ticketed {
    safety: BlobSafety;
    role: string;
    /** The server's row, when the server issued the ticket — it may already be `ready` (deduplicated). */
    blob?: Blob;
}

/** Ids are uuids, so a body names one only where these 36 characters appear in it. */
const uuidPattern = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

/**
 * Files taken on this machine and delivered from it (ADR 0227): tickets, the bytes in the copy,
 * and the outbox items that send them.
 */
export class LocalUploads {
    /**
     * Tickets issued this session, by blob id, for the `PUT` that follows a moment later.
     *
     * In memory, because the gap is the window's two consecutive requests: a process that dies
     * between them leaves a `PUT` with no ticket, which is answered from the bytes and the defaults a
     * browser upload has (a person chose this file, so it is `safe`).
     */
    private readonly tickets = new Map<string, Ticketed>();
    /** Set once the courier exists; see {@link LocalUploads.connect}. */
    private drain: () => Promise<boolean> = () => Promise.resolve(false);

    constructor(
        private readonly store: LocalStore,
        private readonly outbox: Outbox,
        private readonly log: Logger
    ) {}

    /** The courier's drain, which is how {@link deliver} gets the queue moving now rather than later. */
    connect(drain: () => Promise<boolean>): void {
        this.drain = drain;
    }

    /** Remembers a ticket the server issued, for the `PUT` that is about to follow it. */
    ticketed(request: CreateUploadRequest, ticket: UploadTicket): void {
        const blobId = /^\/api\/blobs\/([^/]+)\/content$/.exec(ticket.upload.url)?.[1] ?? ticket.blob.id;
        this.tickets.set(blobId, { safety: request.safety, role: request.role, blob: ticket.blob });
    }

    /**
     * A ticket with no server: the id decided here, and the platform's own ticket call queued with it.
     *
     * The answer is the shape the platform gives, so the window cannot tell — the upload URL is the
     * same route, and this process will be the one to answer it.
     */
    ticketHere(request: CreateUploadRequest): UploadTicket {
        const id = randomUUID();
        const blob: Blob = {
            id,
            sha256: request.sha256,
            size: request.size,
            contentType: request.contentType,
            status: "pending",
            safety: request.safety,
            extractionStatus: "pending",
            createdAt: new Date().toISOString()
        };
        this.outbox.add({
            method: "POST",
            path: url("blobCreate", {}),
            payload: { ...request, id },
            label: "File",
            containerId: request.containerId
        });
        this.tickets.set(id, { safety: request.safety, role: request.role });
        return {
            blob,
            upload: { url: `/api/blobs/${id}/content`, method: "PUT", headers: { "content-type": request.contentType } }
        };
    }

    /**
     * The bytes, taken: kept in the copy where the window will read them, and the `PUT` queued.
     *
     * Answers with the row the window is waiting for. `pending` is the honest status — the platform has
     * not verified anything yet — and nothing in the window reads it as a failure; what matters is that
     * the id is final and the bytes are readable from here at once.
     */
    async take(blobId: string, containerId: string, bytes: Buffer, contentType: string): Promise<Blob> {
        const ticket = this.tickets.get(blobId);
        this.tickets.delete(blobId);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (ticket?.blob && ticket.blob.sha256 !== sha256) {
            // What the platform would answer, and for the same reason: the digest the ticket was asked
            // for is not these bytes, so queuing them would only be a refusal saved up for later.
            throw new UploadRefused("The uploaded bytes do not match the digest that was claimed");
        }
        const blob: Blob = {
            id: blobId,
            sha256,
            size: bytes.byteLength,
            contentType: ticket?.blob?.contentType ?? contentType,
            status: ticket?.blob?.status === "ready" ? "ready" : "pending",
            safety: ticket?.blob?.safety ?? ticket?.safety ?? "safe",
            extractionStatus: ticket?.blob?.extractionStatus ?? "pending",
            createdAt: ticket?.blob?.createdAt ?? new Date().toISOString()
        };
        const path = contentPath(blobId, containerId);
        // The validator the platform will give these bytes (`W/"<sha256>"`), so a later "has this
        // changed?" from this copy is answered 304 rather than with the file again.
        await this.store.putAsync(path, {
            status: 200,
            contentType: blob.contentType,
            body: bytes,
            etag: `W/"${sha256}"`
        });
        this.store.put(rowPath(blobId, containerId), {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify(blob))
        });
        this.outbox.add({
            method: "PUT",
            path,
            payload: { storedBody: path, contentType: blob.contentType } satisfies StoredBody,
            label: "File",
            containerId
        });
        this.log.info({ blobId, containerId, size: bytes.byteLength }, "took a file; it goes to the server from here");
        // Not awaited: the window has its answer, and the delivery is the courier's business.
        void this.drain().catch((error: unknown) => this.log.warn({ err: error }, "could not start a delivery"));
        return blob;
    }

    /**
     * The courier's half, once the platform has the bytes: its row replaces the one written here, so
     * a read of it from this copy says `ready` from now on.
     */
    delivered(path: string, answer: unknown): void {
        const target = uploadTarget(path);
        if (!target || typeof answer !== "object" || answer === null) {
            return;
        }
        this.store.put(rowPath(target.blobId, target.containerId), {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify(answer))
        });
    }

    /** Every upload still in the outbox, delivered or not yet — failed ones included. */
    waiting(): WaitingUpload[] {
        return this.outbox.uploads().flatMap((item) => {
            const target = uploadTarget(item.path);
            return target ? [{ id: item.id, ...target, failed: item.state === "failed" }] : [];
        });
    }

    /** Whether this blob's bytes are on this machine and not yet on the server. */
    isWaiting(blobId: string): boolean {
        return this.waiting().some((upload) => upload.blobId === blobId && !upload.failed);
    }

    /**
     * The paths whose bytes exist nowhere but here, which the copy's size limit must not evict.
     *
     * Failed ones too: the server refused them, and the person deciding what to do about it — retry,
     * or throw it away from the queue — still needs the file to be there.
     */
    keptPaths(): string[] {
        return this.waiting().map((upload) => contentPath(upload.blobId, upload.containerId));
    }

    /**
     * The uploads a call names, by blob id or by the container the bytes were stored through.
     *
     * Read off the raw text of the request rather than a parsed body, because the names sit wherever
     * each plugin put them — `attachments[].blobId` in a chat send, `attachmentIds` in a mail, the
     * path of a render — and the question is only whether one of them appears at all. Ids are uuids,
     * so a match is never an accident of wording.
     */
    namedIn(text: string): WaitingUpload[] {
        const waiting = this.waiting().filter((upload) => !upload.failed);
        if (waiting.length === 0) {
            return [];
        }
        const named = new Set((text.match(uuidPattern) ?? []).map((id) => id.toLowerCase()));
        return waiting.filter(
            (upload) => named.has(upload.blobId.toLowerCase()) || named.has(upload.containerId.toLowerCase())
        );
    }

    /**
     * Delivers these uploads now, and answers whether they have gone.
     *
     * A pass of the courier goes in queue order and stops at the first thing that cannot leave, so a
     * pass that ends with these still waiting means there is no server to give them to — which the
     * caller answers by queuing behind them, or by saying the call needs the server.
     */
    async deliver(uploads: readonly WaitingUpload[]): Promise<boolean> {
        const ids = new Set(uploads.map((upload) => upload.id));
        const outstanding = (): boolean => this.waiting().some((upload) => ids.has(upload.id) && !upload.failed);
        // Twice at most: the pass already under way may have started before these were queued.
        for (let pass = 0; pass < 2 && outstanding(); pass += 1) {
            await this.drain();
        }
        return !outstanding();
    }
}

/** A `PUT` this process refuses for the reason the platform would, answered 400 like the platform. */
export class UploadRefused extends Error {}
