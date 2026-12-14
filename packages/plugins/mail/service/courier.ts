import { courierRetryDelay, sealHolds, sealRequest, type Logger } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * **Sending a mail is this service's job, and a window only asks** (ADR 0025 §5, as chat does).
 *
 * The composer used to be the courier: it prepared the mail, called `send`, and waited on the SMTP
 * conversation — so a mail lived exactly as long as the view that started it, a failure could only
 * be retried by a window that happened to be open, and a laptop closed at the wrong moment left
 * nobody knowing whether it had gone.
 *
 * Now the window prepares what will be sent (the quote, the body's HTML, the embeds exported to
 * files under the draft) and hands it over with one `send`, which this service answers as soon as the
 * request is recorded on the draft, sealed ({@link sealRequest}). From there this module carries it:
 * submits it, retries what failed for a reason that passes, says plainly what failed for a reason
 * that will not, and deletes the draft once the mail has gone. A restart picks up every unfinished one
 * ({@link MailCourier.sweep}).
 *
 * ### Twice is the failure that matters
 *
 * SMTP has no way to ask "did you get this one?", so a retry is made only when the mail certainly did
 * not go: the server answered with a temporary refusal (4xx — it said in so many words that it has
 * not taken it), or the connection never opened. A connection that dropped once it was open may
 * have dropped after the server took the mail, and nodemailer reports a socket error the same way
 * at every stage — so that one is never retried. It is said, as "it may have been sent", and the
 * person decides with the `Sent` folder in front of them. The `Message-ID` is chosen when the request
 * is accepted and kept by every attempt, so a mail sent again after that still carries one id, which
 * is what the receiving side de-duplicates on.
 *
 * And once submitted, the draft is marked `sent` before anything else happens — before the copy is
 * filed, before the draft is deleted — so a crash after the submission is a draft left over, never a
 * second mail.
 */

/** What will be submitted for one draft, decided by the window that pressed Send. */
export interface MailRequest {
    accountId: string;
    to: string[];
    cc: string[];
    subject: string;
    markdown: string;
    /** The body's HTML when it is small; otherwise it is stored against the draft ({@link htmlBlobId}). */
    html?: string;
    htmlBlobId?: string;
    attachmentIds: string[];
    inline: { id: string; cid: string }[];
    inReplyTo?: string;
    references?: string[];
    fromName?: string;
    /** Who pressed Send, as the platform named them. */
    requestedBy: string;
    /** The `Message-ID` every attempt at this request carries. */
    messageId: string;
}

/** The draft's `sending`, as this service writes it. The composer reads `state`, `error` and `retryAt`. */
export interface MailSending {
    at: string;
    state: "sending" | "failed" | "sent";
    error?: string;
    /** When the next attempt is due, for a failure that is expected to pass. */
    retryAt?: string;
    attempts?: number;
    /** Set on a failure that may have come after the server took the mail. */
    maybeSent?: boolean;
    request?: MailRequest;
    seal?: string;
    /** {@link sealSent}, written with `state: "sent"` — the only `sent` the courier tidies after. */
    sentSeal?: string;
}

/**
 * The seal on "the server took this mail": this service's HMAC over the draft and the request, kept
 * apart from the request's own {@link sealRequest} so that one cannot stand in for the other.
 *
 * `sent` is what makes the courier delete the draft and take it out of the server's drafts mailbox,
 * and `config` is written by anybody with `edit` on the draft — so a `sent` without this seal, or
 * with a seal over another draft or request, is not one this service wrote and is left alone
 * (security review 2026-12-14, M4).
 */
export function sealSent(key: string, draftId: string, request: MailRequest): string {
    return sealRequest(key, draftId, { sent: request });
}

export interface MailCourierDeps {
    logger: Logger;
    /** The seal's key: this service's own token, which nothing that writes drafts holds. */
    key: string;
    getDraft(draftId: string): Promise<Container | undefined>;
    /** Replaces `sending` on the draft's current config (and drops the desktop's `queuedAt`); `undefined` removes it. */
    writeSending(draftId: string, sending: MailSending | undefined): Promise<void>;
    listDrafts(): AsyncIterable<Container>;
    /**
     * Composes and submits the mail. Calls `submitted` the moment the SMTP server has taken it, before
     * the copy is filed; answers once the copy is filed (or could not be).
     */
    submit(draft: Container, request: MailRequest, submitted: () => Promise<void>, signal: AbortSignal): Promise<void>;
    /** The mail has gone: the draft out of the drafts mailbox and the tree, the account read again. */
    finish(draft: Container, request: MailRequest): Promise<void>;
    now?: () => number;
}

/** The send recorded on a draft, if one is: what was asked, and how far it got. */
export function readMailSending(container: Container): MailSending | undefined {
    const raw = ((container.config as Record<string, unknown> | null) ?? {}).sending;
    return raw && typeof raw === "object" ? (raw as MailSending) : undefined;
}

/** What a failure means for a mail that was being submitted. */
export type Verdict = "retry" | "refused" | "unknown";

/**
 * Whether a failure passes, will not, or may have come after the mail went.
 *
 * nodemailer's errors carry `responseCode` when the server said something, and a network failure's
 * own code under `originalCode` (or `code` when it was raised by the dial before nodemailer).
 */
export function verdictOn(error: unknown): Verdict {
    if (!(error instanceof Error)) {
        return "refused";
    }
    const failure = error as Error & {
        code?: unknown;
        originalCode?: unknown;
        responseCode?: unknown;
        timeoutType?: unknown;
        status?: unknown;
        cause?: { code?: unknown };
    };
    if (typeof failure.responseCode === "number") {
        // The server answered. A 4xx is SMTP saying "not now" — it has not taken the mail — and a 5xx
        // is it refusing, which it will go on doing.
        return failure.responseCode >= 400 && failure.responseCode < 500 ? "retry" : "refused";
    }
    // The platform, before any SMTP: reading the account, its password, an attachment.
    if (typeof failure.status === "number") {
        return failure.status >= 500 || failure.status === 429 ? "retry" : "refused";
    }
    if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) {
        return "retry";
    }
    const network = [failure.originalCode, failure.code, failure.cause?.code].find(
        (code): code is string => typeof code === "string" && unreachable.test(code)
    );
    if (network) {
        // Never connected, so nothing was offered to anybody.
        return "retry";
    }
    if (typeof failure.timeoutType === "string" && /^(CONNECT|GREETING|UPGRADE)_TIMEOUT$/.test(failure.timeoutType)) {
        // Setting the connection up — the dial, the greeting, the TLS handshake — so no envelope was
        // offered yet. A server that is frozen or overloaded looks exactly like this.
        return "retry";
    }
    if (failure.code === "ETLS") {
        // `STARTTLS` failed, which is before `AUTH` and long before `MAIL FROM`.
        return "retry";
    }
    if (failure.code === "EAUTH" || failure.code === "EENVELOPE" || failure.code === "EMESSAGE") {
        return "refused";
    }
    if (failure.code === "ECONNECTION" || failure.code === "ESOCKET" || failure.code === "ETIMEDOUT") {
        // Dropped once open. Maybe before `DATA`, maybe after the server took it; nodemailer cannot say.
        return "unknown";
    }
    return "refused";
}

/** A dial that did not reach anybody. */
const unreachable = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN)$/;

/**
 * Carries each requested send to the mail server: one attempt at a time per draft, retried or
 * refused by {@link verdictOn}, stoppable, and the outcome written back onto the draft.
 */
export class MailCourier {
    private readonly running = new Map<string, Promise<void>>();
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly stopping = new Set<string>();
    /** The attempt in progress for each draft, so Stop can end one still reaching the server. */
    private readonly attempts = new Map<string, AbortController>();
    /**
     * Drafts this process has submitted. A window holding an old copy of the draft can write its
     * config back over the `sent` mark; this is what stops that from being a second mail.
     */
    private readonly submitted = new Set<string>();

    constructor(private readonly deps: MailCourierDeps) {}

    private now(): number {
        return this.deps.now?.() ?? Date.now();
    }

    /**
     * Takes a request a person made, records it on the draft, and starts it. Answers once it is
     * recorded — the send itself is this service's to finish, whoever is still looking.
     */
    async accept(draft: Container, request: MailRequest): Promise<void> {
        const current = readMailSending(draft);
        if (
            (current && this.sentHolds(draft.id, current)) ||
            this.submitted.has(draft.id) ||
            this.running.has(draft.id) ||
            this.stopping.has(draft.id)
        ) {
            // Gone already, or going: a second press, or a second window, changes nothing.
            return;
        }
        await this.deps.writeSending(draft.id, {
            at: new Date(this.now()).toISOString(),
            state: "sending",
            attempts: 0,
            request,
            seal: sealRequest(this.deps.key, draft.id, request)
        });
        void this.start(draft.id);
    }

    /**
     * Takes a request back, if it is not being submitted at this moment. Answers whether it was —
     * one in the middle of an SMTP conversation is not the composer's to stop.
     */
    async cancel(draftId: string): Promise<boolean> {
        this.clearTimer(draftId);
        // Held off for as long as this takes, so a sweep or a timer cannot start it in between.
        this.stopping.add(draftId);
        try {
            const running = this.running.get(draftId);
            if (running) {
                if (this.submitted.has(draftId)) {
                    return false;
                }
                // An attempt still reaching the server — the slow kind, against one that does not
                // answer — is ended; one that gets through first has gone, and says so below.
                this.attempts.get(draftId)?.abort();
                await running;
            }
            if (this.submitted.has(draftId)) {
                return false;
            }
            const draft = await this.deps.getDraft(draftId);
            const sending = draft ? readMailSending(draft) : undefined;
            if (!draft || !sending) {
                return true;
            }
            if (this.sentHolds(draftId, sending)) {
                return false;
            }
            // Back to an ordinary draft: nothing on it says it was ever asked for.
            await this.deps.writeSending(draftId, undefined);
            return true;
        } finally {
            this.stopping.delete(draftId);
        }
    }

    /** Everything unfinished on the platform, picked up — at startup, and on a timer after that. */
    async sweep(): Promise<void> {
        for await (const draft of this.deps.listDrafts()) {
            const sending = readMailSending(draft);
            if (!sending || sending.state === "failed" || this.running.has(draft.id)) {
                continue;
            }
            const sealed =
                sending.state === "sent"
                    ? this.sentHolds(draft.id, sending)
                    : sealHolds(this.deps.key, draft.id, sending.request, sending.seal);
            if (!sealed) {
                // Not a request this service accepted, or a `sent` it did not write: written by
                // something that may neither send nor have the draft removed from the server.
                continue;
            }
            if (sending.retryAt && Date.parse(sending.retryAt) > this.now() && this.timers.has(draft.id)) {
                continue;
            }
            void this.start(draft.id);
        }
    }

    /** Stops every timer, for a test or a shutdown. */
    close(): void {
        for (const timer of this.timers.values()) {
            clearTimeout(timer);
        }
        this.timers.clear();
    }

    /** Whether a run is in progress for this draft. */
    busy(draftId: string): boolean {
        return this.running.has(draftId);
    }

    /** The run for one draft, at most one at a time. */
    start(draftId: string): Promise<void> {
        const already = this.running.get(draftId);
        if (already) {
            return already;
        }
        if (this.stopping.has(draftId)) {
            return Promise.resolve();
        }
        this.clearTimer(draftId);
        const run = this.run(draftId)
            .catch((error: unknown) => this.deps.logger.warn(`could not deliver mail draft ${draftId}`, error))
            .finally(() => this.running.delete(draftId));
        this.running.set(draftId, run);
        return run;
    }

    private clearTimer(draftId: string): void {
        const timer = this.timers.get(draftId);
        if (timer) {
            clearTimeout(timer);
            this.timers.delete(draftId);
        }
    }

    private async run(draftId: string): Promise<void> {
        // Read again every time: the person may have stopped it, thrown the draft away, or another run
        // may have finished it.
        const draft = await this.deps.getDraft(draftId);
        const sending = draft && !draft.deletedAt ? readMailSending(draft) : undefined;
        if (!draft || !sending?.request) {
            return;
        }
        const request = sending.request;
        if (this.submitted.has(draftId) || (sending.state === "sent" && this.sentHolds(draftId, sending))) {
            // Submitted by an earlier run that did not get to the tidying.
            await this.deps.finish(draft, request);
            return;
        }
        if (sending.state !== "sending" || !sealHolds(this.deps.key, draftId, request, sending.seal)) {
            return;
        }

        let submitted = false;
        const attempt = new AbortController();
        this.attempts.set(draftId, attempt);
        try {
            await this.deps.submit(
                draft,
                request,
                async () => {
                    submitted = true;
                    await this.markSent(draftId, sending);
                },
                attempt.signal
            );
        } catch (error) {
            if (attempt.signal.aborted && !submitted) {
                // Stopped by the person who sent it; {@link cancel} puts the draft back.
                this.deps.logger.info(`mail draft ${draftId} stopped before it went`);
                return;
            }
            if (submitted) {
                // Gone; what failed is the record of it, which `submit` reports rather than raises.
                this.deps.logger.warn(`sent mail draft ${draftId}, then failed`, error);
            } else {
                await this.failed(draftId, sending, error);
                return;
            }
        } finally {
            this.attempts.delete(draftId);
        }
        if (!submitted) {
            // `submit` answered without the server taking it — nothing to tidy, and nothing to retry.
            return;
        }
        await this.deps.finish(draft, request);
    }

    /**
     * The server has taken the draft's mail: remembered for this process, then written on the draft as
     * sent. The promise never rejects.
     */
    private markSent(draftId: string, sending: MailSending): Promise<void> {
        this.submitted.add(draftId);
        const sentSeal = sending.request ? sealSent(this.deps.key, draftId, sending.request) : undefined;
        // Never raised: the mail has gone, and the copy for `Sent` still has to be filed.
        return this.deps
            .writeSending(draftId, { ...sending, state: "sent", error: undefined, retryAt: undefined, sentSeal })
            .catch((error: unknown) => this.deps.logger.warn(`could not mark mail draft ${draftId} sent`, error));
    }

    /** Whether `sending` is a `sent` this service wrote for this draft ({@link sealSent}). */
    private sentHolds(draftId: string, sending: MailSending): boolean {
        if (sending.state !== "sent" || !sending.request) {
            return false;
        }
        return sealHolds(this.deps.key, draftId, { sent: sending.request }, sending.sentSeal);
    }

    private async failed(draftId: string, sending: MailSending, error: unknown): Promise<void> {
        const message = error instanceof Error ? error.message : String(error);
        const attempts = (sending.attempts ?? 0) + 1;
        const verdict = verdictOn(error);
        if (verdict !== "retry") {
            this.deps.logger.warn(`mail draft ${draftId} not sent (${verdict}): ${message}`);
            await this.deps.writeSending(draftId, {
                ...sending,
                state: "failed",
                error:
                    verdict === "unknown"
                        ? `The connection broke while it was being sent, so it may have gone. Look in Sent before sending it again. (${message})`
                        : message,
                attempts,
                retryAt: undefined,
                ...(verdict === "unknown" ? { maybeSent: true } : {})
            });
            return;
        }
        const delay = courierRetryDelay(attempts);
        this.deps.logger.info(
            `mail draft ${draftId} not sent yet (${message}); trying again in ${Math.round(delay / 1000)}s`
        );
        await this.deps.writeSending(draftId, {
            ...sending,
            state: "sending",
            error: message,
            attempts,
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
