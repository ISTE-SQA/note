import type { Container } from "@note/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    DraftCourier,
    canonical,
    messageIdFor,
    passes,
    readSendingState,
    seal,
    sealHolds,
    type CourierDeps,
    type SendRequest,
    type Sending
} from "../service/courier.js";

/**
 * The service as the courier for a sent draft (ADR 0025 §5): the request outlives the window that made
 * it, goes once, and says what happened on the draft itself.
 */

const key = "the-service-secret";
const draftId = "01a00000-0000-7000-8000-00000000d001";

function draftWith(config: Record<string, unknown> = {}): Container {
    return {
        id: draftId,
        type: "rocketchat-draft",
        parentId: "room",
        ownerId: "u1",
        title: "Draft message",
        config: { threadId: "", draft: true, ...config }
    } as unknown as Container;
}

/** The platform's side: one draft, whose config the courier writes, and a record of every write. */
function platform(initial: Container | undefined = draftWith()) {
    let draft = initial;
    const writes: Sending[] = [];
    return {
        writes,
        get draft() {
            return draft;
        },
        set(next: Container | undefined) {
            draft = next;
        },
        deps: {
            getDraft: async () => draft,
            async writeSending(_id: string, sending: Sending) {
                // Through JSON, as the platform's `jsonb` would: undefined fields vanish.
                const stored = JSON.parse(JSON.stringify(sending)) as Sending;
                writes.push(stored);
                if (draft) {
                    draft = { ...draft, config: { ...(draft.config as object), sending: stored } } as Container;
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
const request = { markdown: "hello **there**", written: "hello **there**", requestedBy: "u1" };

function courierFor(
    held: ReturnType<typeof platform>,
    overrides: Partial<CourierDeps> = {}
): { courier: DraftCourier; posts: string[][]; handedOver: string[][] } {
    const posts: string[][] = [];
    const handedOver: string[][] = [];
    const courier = new DraftCourier({
        logger: quiet,
        key,
        ...held.deps,
        async post(_draft, req, already) {
            posts.push([...already]);
            return [...already, req.messageId];
        },
        exists: async () => false,
        async handOver(_draft, _req, posted) {
            handedOver.push(posted);
        },
        ...overrides
    });
    return { courier, posts, handedOver };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("a draft somebody pressed Send on", () => {
    it("is posted once under its own id, recorded, and handed over", async () => {
        const held = platform();
        const { courier, posts, handedOver } = courierFor(held);

        await courier.accept(held.draft!, request);
        await courier.start(draftId);

        expect(posts).toEqual([[]]);
        const sending = readSendingState(held.draft!)!;
        expect(sending.messageIds).toEqual([messageIdFor(draftId)]);
        expect(sending.sent).toBe("hello **there**");
        expect(handedOver).toEqual([[messageIdFor(draftId)]]);
    });

    it("is not posted a second time when only the answer to the first was lost", async () => {
        const held = platform();
        let reached = false;
        const { courier, posts } = courierFor(held, {
            async post() {
                posts.push([]);
                // RocketChat took it; the reply never arrived.
                reached = true;
                throw new TypeError("fetch failed");
            },
            exists: async () => reached
        });

        await courier.accept(held.draft!, request);
        await courier.start(draftId);

        expect(posts).toHaveLength(1);
        expect(readSendingState(held.draft!)!.messageIds).toEqual([messageIdFor(draftId)]);
    });

    it("is one message when the same draft is asked for twice", async () => {
        const held = platform();
        const upstream = new Set<string>();
        const { courier } = courierFor(held, {
            async post(_draft, req) {
                if (upstream.has(req.messageId)) {
                    throw new Error("RocketChat answered 400 for chat.sendMessage");
                }
                upstream.add(req.messageId);
                return [req.messageId];
            },
            exists: async (_draft, id) => upstream.has(id)
        });

        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        // A queued send drained after the person sent it again: a second request, the same draft.
        held.set(draftWith());
        await courier.accept(held.draft!, request);
        await courier.start(draftId);

        expect(upstream.size).toBe(1);
        expect(readSendingState(held.draft!)).toMatchObject({ state: "sending", messageIds: [messageIdFor(draftId)] });
    });

    it("stops, and says why, when RocketChat refuses it", async () => {
        vi.useFakeTimers();
        const held = platform();
        const { courier, posts } = courierFor(held, {
            async post() {
                posts.push([]);
                throw new Error("RocketChat answered 400 for chat.sendMessage");
            }
        });

        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        await vi.advanceTimersByTimeAsync(20 * 60_000);

        const sending = readSendingState(held.draft!)!;
        expect(sending.state).toBe("failed");
        expect(sending.error).toContain("400");
        expect(posts).toHaveLength(1);
    });

    it("is tried again on its own when the failure was one that passes", async () => {
        vi.useFakeTimers();
        const held = platform();
        let down = true;
        const { courier, posts } = courierFor(held, {
            async post(_draft, req, already) {
                posts.push([...already]);
                if (down) {
                    throw new Error("RocketChat answered 503 for chat.sendMessage");
                }
                return [req.messageId];
            }
        });

        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        expect(readSendingState(held.draft!)).toMatchObject({ state: "sending", attempts: 1 });

        down = false;
        await vi.advanceTimersByTimeAsync(5_000);
        await courier.start(draftId);

        expect(posts).toHaveLength(2);
        expect(readSendingState(held.draft!)).toMatchObject({ state: "sending", messageIds: [messageIdFor(draftId)] });
        expect(readSendingState(held.draft!)!.error).toBeUndefined();
    });

    it("resumes uploads after the last one that went", async () => {
        vi.useFakeTimers();
        const held = platform();
        const attachments = [1, 2, 3].map((n) => ({
            blobId: `b${n}`,
            containerId: "room",
            filename: `${n}.png`,
            contentType: "image/png"
        }));
        let failOnce = true;
        const calls: string[][] = [];
        const { courier } = courierFor(held, {
            async post(_draft, req, already, onPosted) {
                calls.push([...already]);
                const ids = [...already];
                for (let index = ids.length; index < req.attachments!.length; index += 1) {
                    if (index === 2 && failOnce) {
                        failOnce = false;
                        throw new TypeError("fetch failed");
                    }
                    ids.push(`up${index}`);
                    await onPosted([...ids]);
                }
                return ids;
            }
        });

        await courier.accept(held.draft!, { ...request, attachments });
        await courier.start(draftId);
        await vi.advanceTimersByTimeAsync(5_000);
        await courier.start(draftId);

        expect(calls).toEqual([[], ["up0", "up1"]]);
        expect(readSendingState(held.draft!)!.messageIds).toEqual(["up0", "up1", "up2"]);
    });

    it("tells the next attempt which upload was stored and not heard back from", async () => {
        vi.useFakeTimers();
        const held = platform();
        const attachments = [{ blobId: "b1", containerId: "room", filename: "1.png", contentType: "image/png" }];
        const seen: (string | undefined)[] = [];
        let first = true;
        const { courier } = courierFor(held, {
            async post(_draft, _req, already, onPosted, upload) {
                seen.push(upload?.stored?.fileId);
                if (first) {
                    first = false;
                    await upload!.onStored({ index: 0, fileId: "F1", at: new Date().toISOString() });
                    // The confirmation went out and its answer never came back.
                    throw new TypeError("fetch failed");
                }
                // The next attempt finds the message carrying F1 rather than posting it again.
                const ids = [...already, "carrying-F1"];
                await onPosted(ids);
                return ids;
            }
        });

        await courier.accept(held.draft!, { ...request, attachments });
        await courier.start(draftId);
        expect(readSendingState(held.draft!)!.stored?.fileId).toBe("F1");
        await vi.advanceTimersByTimeAsync(5_000);
        await courier.start(draftId);

        expect(seen).toEqual([undefined, "F1"]);
        const sending = readSendingState(held.draft!)!;
        expect(sending.messageIds).toEqual(["carrying-F1"]);
        expect(sending.stored).toBeUndefined();
    });

    it("stops when it was taken back into the box", async () => {
        vi.useFakeTimers();
        const held = platform();
        let attempts = 0;
        const { courier } = courierFor(held, {
            async post() {
                attempts += 1;
                throw new TypeError("fetch failed");
            }
        });

        await courier.accept(held.draft!, request);
        await courier.start(draftId);
        // Edit: the window clears `sending`.
        held.set(draftWith());
        await vi.advanceTimersByTimeAsync(20 * 60_000);

        expect(attempts).toBe(1);
    });
});

describe("after a restart", () => {
    it("picks up a request this service accepted", async () => {
        const full: SendRequest = { ...request, messageId: messageIdFor(draftId) };
        const held = platform(
            draftWith({
                sending: {
                    at: new Date().toISOString(),
                    state: "sending",
                    request: full,
                    seal: seal(key, draftId, full)
                }
            })
        );
        const { courier, posts } = courierFor(held);

        await courier.sweep();
        await courier.start(draftId);

        expect(posts).toHaveLength(1);
    });

    /**
     * The agent may draft and never send (§8), and it can write a draft's config. A request that is
     * only a field would be a send it could make.
     */
    it("does not send a request nobody accepted, whoever wrote it", async () => {
        const forged: SendRequest = { ...request, messageId: messageIdFor(draftId) };
        const held = platform(
            draftWith({
                sending: { at: new Date().toISOString(), state: "sending", request: forged, seal: "00".repeat(32) }
            })
        );
        const { courier, posts } = courierFor(held);

        await courier.sweep();
        await courier.start(draftId);

        expect(posts).toEqual([]);
    });

    it("does not send a request whose seal was made for another draft", async () => {
        const full: SendRequest = { ...request, messageId: messageIdFor(draftId) };
        const held = platform(
            draftWith({
                sending: {
                    at: new Date().toISOString(),
                    state: "sending",
                    request: full,
                    seal: seal(key, "another", full)
                }
            })
        );
        const { courier, posts } = courierFor(held);

        await courier.sweep();
        await courier.start(draftId);

        expect(posts).toEqual([]);
    });
});

describe("the seal", () => {
    it("holds over a request whose keys the database put in another order", () => {
        const full: SendRequest = { ...request, messageId: messageIdFor(draftId), threadId: "t1" };
        const sealed = seal(key, draftId, full);
        // `jsonb` orders keys by length, then bytes.
        const reordered = JSON.parse(
            `{"threadId":"t1","markdown":${JSON.stringify(full.markdown)},"messageId":"${full.messageId}","written":${JSON.stringify(full.written)},"requestedBy":"u1"}`
        ) as SendRequest;
        expect(canonical(reordered)).toBe(canonical(full));
        expect(sealHolds(key, draftId, { at: "", state: "sending", request: reordered, seal: sealed })).toBe(true);
    });

    it("does not hold over a request somebody changed", () => {
        const full: SendRequest = { ...request, messageId: messageIdFor(draftId) };
        const sealed = seal(key, draftId, full);
        const changed = { ...full, markdown: "something else" };
        expect(sealHolds(key, draftId, { at: "", state: "sending", request: changed, seal: sealed })).toBe(false);
    });
});

describe("which failures pass", () => {
    it("are the network, a server that is down or busy, and an expired session", () => {
        expect(passes(new TypeError("fetch failed"))).toBe(true);
        expect(passes(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe(true);
        expect(passes(new Error("RocketChat answered 502 for chat.sendMessage"))).toBe(true);
        expect(passes(new Error("RocketChat answered 429 for rooms.media/x"))).toBe(true);
        expect(passes(new Error("RocketChat answered 401 for chat.sendMessage"))).toBe(true);
    });

    it("are not a refusal of this message", () => {
        expect(passes(new Error("RocketChat answered 400 for chat.sendMessage"))).toBe(false);
        expect(passes(new Error("RocketChat answered 403 for chat.sendMessage"))).toBe(false);
        expect(passes(new Error("That draft's room has no upstream id"))).toBe(false);
    });
});

describe("the id a message is posted under", () => {
    it("is RocketChat's shape, and the same for every attempt at one draft", () => {
        expect(messageIdFor(draftId)).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTWXYZabcdefghijkmnopqrstuvwxyz]{17}$/);
        expect(messageIdFor(draftId)).toBe(messageIdFor(draftId));
        expect(messageIdFor("another")).not.toBe(messageIdFor(draftId));
    });
});
