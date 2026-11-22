import { createHash } from "node:crypto";
import {
    canonical,
    courierRetryDelay,
    courierRetryDelays,
    sealHolds as sealOver,
    sealRequest,
    type Logger
} from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * **Sending is this service's job, and a window only asks** (ADR 0025 §5).
 *
 * A window used to be the courier: it rendered the embeds, posted, waited for the answer and wrote
 * the outcome onto the draft. So a send lived exactly as long as the view that started it — switching
 * the tab at the wrong moment failed it, a closed laptop left a row saying "This window stopped before
 * it was sent", and a failure could only be retried by a window that happened to be open. None of that
 * is a property of sending a chat message; it was a property of where the code ran.
 *
 * Now the window prepares what RocketChat will be sent (the translation, and its pictures uploaded),
 * and hands it over with one `send` call that this service answers at once. From that answer on, the
 * request is on the draft, sealed, and this module carries it: posts it, records what RocketChat named,
 * retries what failed for a reason that passes, and says plainly what failed for a reason that will
 * not. A restart picks every unfinished one up again ({@link DraftCourier.sweep}).
 *
 * ### Sealed, because the agent can write a draft
 *
 * The agent may draft and never send (`Note.md` §8, ADR 0035), and a draft's config is something it can
 * write. A request that were only a field on the draft would therefore be a send the agent could make.
 * So the request is accepted through the `send` action — a push a person presses, which the agent has
 * no tool for — and recorded with an HMAC under this service's own secret. The sweep delivers only what
 * carries a seal that verifies over exactly that draft and exactly that request.
 *
 * ### Once, and twice is the failure that matters
 *
 * The failure worth designing for is not a request lost but an **answer** lost: RocketChat has the
 * message and the reply never came back. A plain message is posted under an id derived from the draft,
 * and when posting it fails RocketChat is asked whether a message with that id exists — so a lost
 * answer, a retry or a second request for the same draft finds the first send rather than repeating
 * it (RocketChat refuses a second message under one id). An upload cannot carry an id, and a second confirmation of one
 * stored file posts it twice; so each upload's file id is recorded once it is stored (`stored`), each
 * posted one as it goes (`posted`), and a retry looks for the message carrying a stored file before
 * posting it — and resumes after the last one that went.
 */

/** What RocketChat will be sent for one draft, decided by the window that pressed Send. */
export interface SendRequest {
    /** The text in RocketChat's dialect. */
    markdown: string;
    threadId?: string;
    attachments?: { blobId: string; containerId: string; filename: string; contentType: string }[];
    /** The draft as it was written, embeds and all — what Note shows once it is a message. */
    written?: string;
    /** Who pressed Send, as the platform named them. */
    requestedBy: string;
    /** The id a plain message is posted under, so a second attempt can find the first. */
    messageId: string;
}

/** The draft's `sending`, as this service writes it. The window reads `at`, `state`, `error` and the ids. */
export interface Sending {
    at: string;
    state: "sending" | "failed";
    error?: string;
    /** When the next attempt is due, for a failure that is expected to pass. */
    retryAt?: string;
    attempts?: number;
    request?: SendRequest;
    seal?: string;
    /** Upstream ids posted so far, in order — the resumption point for a send with uploads. */
    posted?: string[];
    /** The upload after those, stored and maybe posted — see {@link StoredUpload}. */
    stored?: StoredUpload;
    /** The upstream messages it became, once every part of it has gone. */
    messageIds?: string[];
    /** What RocketChat was sent, for a hand-over finished later. */
    sent?: string;
    adoptedAs?: string;
}

/**
 * An upload stored upstream and not yet known to be posted: its file id, so a retry can look for the
 * message carrying it before posting it again (RocketChat posts a second confirmation twice).
 */
export interface StoredUpload {
    /** Which of the request's attachments. */
    index: number;
    fileId: string;
    at: string;
}

export interface UploadProgress {
    stored?: StoredUpload;
    /** Called once an upload is stored, before it is posted; `undefined` once it is posted. */
    onStored(stored: StoredUpload | undefined): Promise<void>;
}

export interface CourierDeps {
    logger: Logger;
    /** The seal's key: this service's own secret, which nothing that writes drafts holds. */
    key: string;
    getDraft(draftId: string): Promise<Container | undefined>;
    /** Merges `sending` onto the draft's current config. */
    writeSending(draftId: string, sending: Sending): Promise<void>;
    listDrafts(): AsyncIterable<Container>;
    /**
     * Posts the parts of `request` after the `already` posted ones, calling `onPosted` with the ids so
     * far after each. Answers every id, `already` included.
     */
    post(
        draft: Container,
        request: SendRequest,
        already: string[],
        onPosted: (ids: string[]) => Promise<void>,
        upload?: UploadProgress
    ): Promise<string[]>;
    /** Whether RocketChat holds a message under this id, in the draft's room. */
    exists(draft: Container, messageId: string): Promise<boolean>;
    /** Reads the room back and turns the draft into its message (`handOver`/`adoptLater` in main). */
    handOver(draft: Container, request: SendRequest, posted: string[]): Promise<void>;
    now?: () => number;
}

/** How long after a failure that passes the next attempt comes (shared with mail's courier). */
export const retryDelays = courierRetryDelays;

export { canonical };

/** The send recorded on a draft, if one is: what was asked, and how far it got. */
export function readSendingState(container: Container): Sending | undefined {
    const raw = ((container.config as Record<string, unknown> | null) ?? {}).sending;
    return raw && typeof raw === "object" ? (raw as Sending) : undefined;
}

/**
 * The id RocketChat is asked to store a plain message under: 17 characters of its own alphabet, from
 * the draft's id, so that every attempt at one draft names the same message.
 */
export function messageIdFor(draftId: string): string {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTWXYZabcdefghijkmnopqrstuvwxyz";
    const digest = createHash("sha256").update(`note-draft:${draftId}`).digest();
    let id = "";
    for (let index = 0; index < 17; index += 1) {
        id += alphabet[digest[index]! % alphabet.length];
    }
    return id;
}

/** The seal over a send request, which ties it to this draft and this service's key. */
export function seal(key: string, draftId: string, request: SendRequest): string {
    return sealRequest(key, draftId, request);
}

/** Whether a recorded send still carries a seal this service made for this draft and that request. */
export function sealHolds(key: string, draftId: string, sending: Sending): boolean {
    return sealOver(key, draftId, sending.request, sending.seal);
}

/**
 * Whether a failure is one that passes — the network, a server that is down or busy, a session that
 * expired — rather than RocketChat refusing this message, which it would go on doing.
 */
export function passes(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    if (error.name === "AbortError" || error.name === "TimeoutError") {
        return true;
    }
    if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) {
        return true;
    }
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    if (
        typeof code === "string" &&
        /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR)/.test(code)
    ) {
        return true;
    }
    const upstream = /RocketChat answered (\d{3})/.exec(error.message);
    if (upstream) {
        const status = Number(upstream[1]);
        return status >= 500 || status === 429 || status === 408 || status === 401;
    }
    if (/rate-limiting/i.test(error.message)) {
        return true;
    }
    // The platform's own client: a 5xx is the platform unwell, a 4xx is it refusing.
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" && status >= 500;
}

/**
 * Carries each requested send to RocketChat: one attempt at a time per draft, retried while the
 * failure is one that {@link passes}, and the outcome written back onto the draft.
 */
export class DraftCourier {
    private readonly running = new Map<string, Promise<void>>();
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(private readonly deps: CourierDeps) {}

    private now(): number {
        return this.deps.now?.() ?? Date.now();
    }

    /**
     * Takes a request a person made, records it on the draft, and starts it. Answers once it is
     * recorded — the send itself is this service's to finish, whoever is still looking.
     */
    async accept(draft: Container, request: Omit<SendRequest, "messageId">): Promise<void> {
        const current = readSendingState(draft);
        if (current?.messageIds?.length) {
            // Posted already: only the hand-over is outstanding, and a retry must not say it twice.
            this.start(draft.id);
            return;
        }
        if (this.running.has(draft.id)) {
            return;
        }
        const full: SendRequest = { ...request, messageId: messageIdFor(draft.id) };
        await this.deps.writeSending(draft.id, {
            at: new Date(this.now()).toISOString(),
            state: "sending",
            attempts: 0,
            request: full,
            seal: seal(this.deps.key, draft.id, full),
            // What already went for this draft survives a second request for it.
            ...(current?.posted?.length ? { posted: current.posted } : {})
        });
        this.start(draft.id);
    }

    /** Everything unfinished on the platform, picked up — at startup, and on a timer after that. */
    async sweep(): Promise<void> {
        for await (const draft of this.deps.listDrafts()) {
            const sending = readSendingState(draft);
            if (!sending || sending.adoptedAs || sending.state === "failed" || this.running.has(draft.id)) {
                continue;
            }
            if (!sending.messageIds?.length && !sealHolds(this.deps.key, draft.id, sending)) {
                // Not a request this service accepted: written by something that may not send.
                continue;
            }
            if (sending.retryAt && Date.parse(sending.retryAt) > this.now() && this.timers.has(draft.id)) {
                continue;
            }
            this.start(draft.id);
        }
    }

    /** Stops every timer, for a test or a shutdown. */
    close(): void {
        for (const timer of this.timers.values()) {
            clearTimeout(timer);
        }
        this.timers.clear();
    }

    /** The run for one draft, at most one at a time. */
    start(draftId: string): Promise<void> {
        const already = this.running.get(draftId);
        if (already) {
            return already;
        }
        const timer = this.timers.get(draftId);
        if (timer) {
            clearTimeout(timer);
            this.timers.delete(draftId);
        }
        const run = this.run(draftId)
            .catch((error: unknown) => this.deps.logger.warn(`could not deliver draft ${draftId}`, error))
            .finally(() => this.running.delete(draftId));
        this.running.set(draftId, run);
        return run;
    }

    /** Whether a run is in progress for this draft. */
    busy(draftId: string): boolean {
        return this.running.has(draftId);
    }

    private async run(draftId: string): Promise<void> {
        // Read again every time: the person may have taken it back (Edit), thrown it away, or another
        // run may have finished it.
        const draft = await this.deps.getDraft(draftId);
        const sending = draft && !draft.deletedAt ? readSendingState(draft) : undefined;
        if (!draft || !sending || sending.adoptedAs) {
            return;
        }
        const request = sending.request;
        if (sending.messageIds?.length) {
            if (request) {
                await this.deps.handOver(draft, request, sending.messageIds);
            }
            return;
        }
        if (!request || !sealHolds(this.deps.key, draftId, sending)) {
            return;
        }
        await this.deliver(draftId, draft, sending, request);
    }

    /**
     * Posts a sealed request that has not gone yet, recording each part on the draft as it goes, and
     * hands it over once all of it went; a failure goes to {@link failed} instead.
     */
    private async deliver(draftId: string, draft: Container, sending: Sending, request: SendRequest): Promise<void> {
        let posted = sending.posted ?? [];
        let stored = sending.stored;
        const plain = (request.attachments?.length ?? 0) === 0;
        try {
            posted = await this.deps.post(
                draft,
                request,
                posted,
                async (ids) => {
                    posted = ids;
                    stored = undefined;
                    await this.deps.writeSending(draftId, { ...sending, posted: ids, stored: undefined });
                },
                {
                    stored,
                    onStored: async (next) => {
                        stored = next;
                        await this.deps.writeSending(draftId, { ...sending, posted, stored: next });
                    }
                }
            );
        } catch (error) {
            // A plain message is posted under its own id, so a failure may be RocketChat refusing a
            // second message under that id — an earlier attempt, or a second request for the same
            // draft, already went — or an answer lost on the way back. Either way it is there.
            if (plain && posted.length === 0 && (await this.deps.exists(draft, request.messageId).catch(() => false))) {
                posted = [request.messageId];
            } else {
                await this.failed(draftId, { ...sending, stored }, posted, error);
                return;
            }
        }

        const done: Sending = {
            ...sending,
            state: "sending",
            error: undefined,
            retryAt: undefined,
            posted,
            stored: undefined,
            messageIds: posted,
            sent: request.markdown
        };
        // The ids before the read-back, so a window hides the translation the mirror is about to file.
        await this.deps.writeSending(draftId, done);
        await this.deps.handOver(draft, request, posted);
    }

    private async failed(draftId: string, sending: Sending, posted: string[], error: unknown): Promise<void> {
        const message = error instanceof Error ? error.message : String(error);
        const attempts = (sending.attempts ?? 0) + 1;
        if (!passes(error)) {
            this.deps.logger.warn(`RocketChat refused draft ${draftId}: ${message}`);
            await this.deps.writeSending(draftId, {
                ...sending,
                state: "failed",
                error: message,
                attempts,
                posted,
                retryAt: undefined
            });
            return;
        }
        const delay = courierRetryDelay(attempts);
        this.deps.logger.info(
            `draft ${draftId} not sent yet (${message}); trying again in ${Math.round(delay / 1000)}s`
        );
        await this.deps.writeSending(draftId, {
            ...sending,
            state: "sending",
            error: message,
            attempts,
            posted,
            retryAt: new Date(this.now() + delay).toISOString()
        });
        const timer = setTimeout(() => {
            this.timers.delete(draftId);
            void this.start(draftId);
        }, delay);
        timer.unref?.();
        this.timers.set(draftId, timer);
    }
}
