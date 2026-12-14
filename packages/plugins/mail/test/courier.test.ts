import { sealRequest } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    MailCourier,
    readMailSending,
    sealSent,
    verdictOn,
    type MailCourierDeps,
    type MailRequest,
    type MailSending
} from "../service/courier.js";

/**
 * The mail service as the courier for a sent draft (ADR 0025 §5, as chat): the request outlives the
 * window that made it, goes once, and says what happened on the draft itself.
 */

const key = "the-service-secret";
const draftId = "01a00000-0000-7000-8000-00000000d002";

function draftWith(config: Record<string, unknown> = {}): Container {
    return {
        id: draftId,
        type: "mail-draft",
        parentId: "drafts",
        ownerId: "u1",
        title: "Lunch",
        config: { mode: "new", draft: true, ...config }
    } as unknown as Container;
}

function platform(initial: Container | undefined = draftWith()) {
    let draft = initial;
    const writes: (MailSending | undefined)[] = [];
    return {
        writes,
        get draft() {
            return draft;
        },
        deps: {
            getDraft: async () => draft,
            async writeSending(_id: string, sending: MailSending | undefined) {
                // Through JSON, as the platform's `jsonb` would: undefined fields vanish.
                const stored = sending ? (JSON.parse(JSON.stringify(sending)) as MailSending) : undefined;
                writes.push(stored);
                if (draft) {
                    const rest = { ...(draft.config as Record<string, unknown>) };
                    delete rest.sending;
                    draft = { ...draft, config: stored ? { ...rest, sending: stored } : rest } as Container;
                }
            },
            async *listDrafts() {
                if (draft) {
                    yield draft;
                }
            }
        }
    };
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const request: MailRequest = {
    accountId: "account",
    to: ["bob@example.org"],
    cc: [],
    subject: "Lunch",
    markdown: "Twelve?",
    attachmentIds: [],
    inline: [],
    requestedBy: "u1",
    messageId: "<fixed@example.org>"
};

function courierFor(held: ReturnType<typeof platform>, overrides: Partial<MailCourierDeps> = {}) {
    const submitted: MailRequest[] = [];
    const finished: string[] = [];
    const courier = new MailCourier({
        logger: quiet,
        key,
        ...held.deps,
        async submit(_draft, req, onSubmitted) {
            submitted.push(req);
            await onSubmitted();
        },
        async finish(draft) {
            finished.push(draft.id);
        },
        ...overrides
    });
    return { courier, submitted, finished };
}

function smtpError(message: string, fields: Record<string, unknown>): Error {
    return Object.assign(new Error(message), fields);
}

afterEach(() => {
    vi.useRealTimers();
});

describe("a mail handed to the service", () => {
    it("is recorded on the draft, sealed, then sent and tidied", async () => {
        const held = platform();
        const { courier, submitted, finished } = courierFor(held);
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(held.writes[0]).toMatchObject({ state: "sending", request, seal: sealRequest(key, draftId, request) });
        expect(submitted).toHaveLength(1);
        expect(readMailSending(held.draft!)?.state).toBe("sent");
        expect(finished).toEqual([draftId]);
    });

    it("is sent once when Send is pressed twice", async () => {
        const held = platform();
        const { courier, submitted } = courierFor(held);
        await courier.accept(held.draft!, request);
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(submitted).toHaveLength(1);
    });

    it("is not sent again when a window writes an old copy of the draft back over the sent mark", async () => {
        const held = platform();
        let finish = true;
        const { courier, submitted } = courierFor(held, {
            async finish() {
                finish = false;
            }
        });
        await courier.accept(held.draft!, request);
        const before = held.draft!;
        await courier.start(draftId);
        expect(finish).toBe(false);
        // The stale window: `sending` back to the state it had before it went.
        await held.deps.writeSending(draftId, readMailSending(before));
        await courier.sweep();
        await courier.start(draftId);
        expect(submitted).toHaveLength(1);
    });

    it("tries again, later, when the server says not now", async () => {
        vi.useFakeTimers();
        const held = platform();
        let attempts = 0;
        const { courier, submitted } = courierFor(held, {
            async submit(_draft, req, onSubmitted) {
                attempts += 1;
                if (attempts === 1) {
                    throw smtpError("Try again later", { code: "EENVELOPE", responseCode: 451 });
                }
                submitted.push(req);
                await onSubmitted();
            }
        });
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(readMailSending(held.draft!)).toMatchObject({ state: "sending", attempts: 1 });
        expect(readMailSending(held.draft!)?.retryAt).toBeTruthy();
        await vi.advanceTimersByTimeAsync(5_000);
        await courier.start(draftId);
        expect(submitted).toHaveLength(1);
        expect(readMailSending(held.draft!)?.state).toBe("sent");
    });

    it("says plainly when the server refuses it, and does not try again", async () => {
        const held = platform();
        const { courier } = courierFor(held, {
            async submit() {
                throw smtpError("Mailbox unavailable", { code: "EENVELOPE", responseCode: 550 });
            }
        });
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(readMailSending(held.draft!)).toMatchObject({ state: "failed", error: "Mailbox unavailable" });
        expect(readMailSending(held.draft!)?.retryAt).toBeUndefined();
    });

    it("never sends again a mail whose connection broke once it was open", async () => {
        const held = platform();
        let attempts = 0;
        const { courier } = courierFor(held, {
            async submit() {
                attempts += 1;
                throw smtpError("Connection closed unexpectedly", { code: "ECONNECTION", command: "CONN" });
            }
        });
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        await courier.sweep();
        await courier.start(draftId);
        expect(attempts).toBe(1);
        expect(readMailSending(held.draft!)).toMatchObject({ state: "failed", maybeSent: true });
    });

    it("is not sent from a request the service did not seal", async () => {
        const held = platform(
            draftWith({ sending: { at: new Date().toISOString(), state: "sending", request, seal: "00".repeat(32) } })
        );
        const { courier, submitted } = courierFor(held);
        await courier.sweep();
        await courier.start(draftId);
        expect(submitted).toHaveLength(0);
    });

    it("picks up a sealed request after a restart", async () => {
        const held = platform(
            draftWith({
                sending: {
                    at: new Date().toISOString(),
                    state: "sending",
                    request,
                    seal: sealRequest(key, draftId, request)
                }
            })
        );
        const { courier, submitted } = courierFor(held);
        await courier.sweep();
        await courier.start(draftId);
        expect(submitted).toHaveLength(1);
    });

    it("finishes the tidying of one that was sent before a restart, without sending it", async () => {
        const held = platform(
            draftWith({
                sending: {
                    at: new Date().toISOString(),
                    state: "sent",
                    request,
                    seal: sealRequest(key, draftId, request),
                    sentSeal: sealSent(key, draftId, request)
                }
            })
        );
        const { courier, submitted, finished } = courierFor(held);
        await courier.sweep();
        await courier.start(draftId);
        expect(submitted).toHaveLength(0);
        expect(finished).toEqual([draftId]);
    });

    it("seals the sent mark it writes", async () => {
        const held = platform();
        const { courier } = courierFor(held);
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(readMailSending(held.draft!)).toMatchObject({
            state: "sent",
            sentSeal: sealSent(key, draftId, request)
        });
    });

    it("does not tidy away a draft whose sent mark it did not write", async () => {
        // Security review 2026-12-14, M4: tidying deletes the draft and its copy on the mail server,
        // and anybody with `edit` on the draft writes its config. The request's own seal is not the
        // sent mark's, and a seal over another draft is not this one's.
        for (const sentSeal of [undefined, sealRequest(key, draftId, request), sealSent(key, "another", request)]) {
            const held = platform(
                draftWith({
                    sending: {
                        at: new Date().toISOString(),
                        state: "sent",
                        request,
                        seal: sealRequest(key, draftId, request),
                        ...(sentSeal ? { sentSeal } : {})
                    }
                })
            );
            const { courier, submitted, finished } = courierFor(held);
            await courier.sweep();
            await courier.start(draftId);
            expect(submitted).toHaveLength(0);
            expect(finished).toEqual([]);
        }
    });

    it("still sends a draft whose sent mark it did not write", async () => {
        const held = platform(draftWith({ sending: { at: new Date().toISOString(), state: "sent", request } }));
        const { courier, submitted } = courierFor(held);
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(submitted).toHaveLength(1);
    });

    it("can be stopped while it waits, and is then an ordinary draft", async () => {
        vi.useFakeTimers();
        const held = platform();
        const { courier, submitted } = courierFor(held, {
            async submit() {
                throw smtpError("connect ECONNREFUSED", { code: "ESOCKET", originalCode: "ECONNREFUSED" });
            }
        });
        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(await courier.cancel(draftId)).toBe(true);
        expect(readMailSending(held.draft!)).toBeUndefined();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(submitted).toHaveLength(0);
    });

    it("can be stopped while an attempt is still reaching the server", async () => {
        const held = platform();
        let aborted = false;
        const { courier, submitted } = courierFor(held, {
            submit: (_draft, _req, _onSubmitted, signal) =>
                new Promise((_resolve, reject) => {
                    signal.addEventListener("abort", () => {
                        aborted = true;
                        reject(new Error("Stopped by the sender."));
                    });
                })
        });
        await courier.accept(held.draft!, request);
        void courier.start(draftId);
        expect(await courier.cancel(draftId)).toBe(true);
        expect(aborted).toBe(true);
        expect(submitted).toHaveLength(0);
        expect(readMailSending(held.draft!)).toBeUndefined();
    });

    it("says it could not stop one the server has already taken", async () => {
        const held = platform();
        let release: () => void = () => {};
        const { courier } = courierFor(held, {
            async submit(_draft, _req, onSubmitted) {
                await onSubmitted();
                await new Promise<void>((resolve) => (release = resolve));
            }
        });
        await courier.accept(held.draft!, request);
        void courier.start(draftId);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(await courier.cancel(draftId)).toBe(false);
        release();
    });
});

describe("what a failure means", () => {
    it("retries what never reached anybody, or was told not now", () => {
        expect(verdictOn(smtpError("x", { code: "ESOCKET", originalCode: "ECONNREFUSED" }))).toBe("retry");
        expect(verdictOn(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }))).toBe("retry");
        expect(
            verdictOn(smtpError("Greeting never received", { code: "ETIMEDOUT", timeoutType: "GREETING_TIMEOUT" }))
        ).toBe("retry");
        // A frozen server answered the TLS fallback's handshake with nothing either (measured, 2026-11-06).
        expect(
            verdictOn(smtpError("TLS handshake timed out", { code: "ETIMEDOUT", timeoutType: "UPGRADE_TIMEOUT" }))
        ).toBe("retry");
        expect(verdictOn(smtpError("busy", { code: "EMESSAGE", responseCode: 421 }))).toBe("retry");
        expect(verdictOn(Object.assign(new Error("platform"), { status: 503 }))).toBe("retry");
    });

    it("gives up on a refusal", () => {
        expect(verdictOn(smtpError("Invalid login", { code: "EAUTH", responseCode: 535 }))).toBe("refused");
        expect(verdictOn(new Error("That attachment is not yours to send."))).toBe("refused");
    });

    it("will not guess about a connection that broke once open", () => {
        expect(verdictOn(smtpError("socket hang up", { code: "ESOCKET", command: "CONN" }))).toBe("unknown");
        expect(verdictOn(smtpError("Timeout", { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT" }))).toBe("unknown");
    });
});
