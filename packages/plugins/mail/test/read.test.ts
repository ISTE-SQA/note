import {
    drawnRead,
    HELD_AFTER_MS,
    markRead,
    owed,
    OWED_FOR_MS,
    readHere,
    RETRY_AFTER_MS,
    RETRY_SCHEDULE_MS,
    settleOwed
} from "../src/lib/read";
import type { ContainerContext } from "@note/plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

/**
 * The guards around "this mail has been read".
 *
 * Worth its own suite because of what the callers are: views that reload whenever anything beneath
 * them changes, asking on every draw where something is still unseen. That is the right shape — a
 * message arriving unread in an open thread should be marked too — and it is one missing guard away
 * from a request per revision, on a call whose own answer *is* a revision.
 */

interface Call {
    containerId: string;
    action: string;
}

/** Only the two members `markRead` touches; the rest of a context is not its business. */
function fakeCtx(answer: (call: Call) => Promise<unknown> = async () => ({ read: 1 })) {
    const calls: Call[] = [];
    const logged: string[] = [];
    const ctx = {
        rpc: (request: { containerId: string; action: string }) => {
            calls.push({ containerId: request.containerId, action: request.action });
            return answer(request);
        },
        log: {
            debug: (message: string) => logged.push(message),
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined
        }
    } as unknown as ContainerContext;
    return { ctx, calls, logged };
}

/** What the shell throws for a 403: an error with the status on it (`ApiRequestError`). */
function forbidden(): Error {
    return Object.assign(new Error("You may not edit that container"), { status: 403 });
}

/** The module keeps its state per container id, so every test needs an id of its own. */
let next = 0;
function anId(): string {
    next += 1;
    return `container-${next}`;
}

describe("markRead", () => {
    it("asks the service to read the container it was given", async () => {
        const { ctx, calls } = fakeCtx();
        const id = anId();

        markRead(ctx, id);
        await Promise.resolve();

        expect(calls).toEqual([{ containerId: id, action: "read" }]);
    });

    it("sends one call while one is in flight, however many times it is asked", async () => {
        let release: (() => void) | undefined;
        const { ctx, calls } = fakeCtx(() => new Promise((resolve) => (release = () => resolve({ read: 3 }))));
        const id = anId();

        // A thread of fifteen, redrawn three times as its messages land.
        markRead(ctx, id);
        markRead(ctx, id);
        markRead(ctx, id);

        expect(calls).toHaveLength(1);
        release!();
    });

    it("asks again once the first call has finished, for a mail that arrived unread since", async () => {
        const { ctx, calls } = fakeCtx();
        const id = anId();

        markRead(ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));
        markRead(ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calls).toHaveLength(2);
    });

    it("stops asking after the platform refuses, rather than once per redraw", async () => {
        const { ctx, calls, logged } = fakeCtx(async () => {
            throw forbidden();
        });
        const id = anId();

        markRead(ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));
        markRead(ctx, id);
        markRead(ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calls).toHaveLength(1);
        expect(logged).toEqual(["could not mark this mail read"]);
    });

    it("keeps a refusal to the container it was refused for", async () => {
        const refused = anId();
        const other = anId();
        const { ctx, calls } = fakeCtx(async (call) => {
            if (call.containerId === refused) {
                throw forbidden();
            }
            return { read: 1 };
        });

        markRead(ctx, refused);
        await new Promise((resolve) => setTimeout(resolve, 0));
        markRead(ctx, refused);
        markRead(ctx, other);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calls.map((call) => call.containerId)).toEqual([refused, other]);
    });

    it("never throws at the caller: nothing on screen is waiting for this", () => {
        const { ctx } = fakeCtx(async () => {
            throw new Error("the service is not answering");
        });

        expect(() => markRead(ctx, anId())).not.toThrow();
    });

    it("asks again after a failure that was not a refusal, once the wait is over", async () => {
        let clock = 1_000_000;
        let failing = true;
        const { ctx, calls } = fakeCtx(async () => {
            if (failing) {
                throw Object.assign(new Error("Bad Gateway"), { status: 502 });
            }
            return { read: 1 };
        });
        const id = anId();
        const now = () => clock;

        // The service restarting under a deploy: the first open fails.
        markRead(ctx, id, { now });
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Redraws inside the wait send nothing.
        markRead(ctx, id, { now });
        clock += RETRY_AFTER_MS - 1;
        markRead(ctx, id, { now });
        expect(calls).toHaveLength(1);

        // Opened again once it is back: asked again, and marked.
        failing = false;
        clock += 1;
        markRead(ctx, id, { now });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toHaveLength(2);

        // And the failure is forgotten, so the next unread mail in it is asked for straight away.
        markRead(ctx, id, { now });
        expect(calls).toHaveLength(3);
    });

    it("treats a failure with no status — a lost network — as passing, not as a refusal", async () => {
        let clock = 0;
        const { ctx, calls } = fakeCtx(async () => {
            throw new TypeError("Failed to fetch");
        });
        const id = anId();

        markRead(ctx, id, { now: () => clock });
        await new Promise((resolve) => setTimeout(resolve, 0));
        clock += RETRY_AFTER_MS;
        markRead(ctx, id, { now: () => clock });

        expect(calls).toHaveLength(2);
    });

    /**
     * Offline, the shell refuses the call by throwing before there is a promise. That escaped, and a
     * thread opened offline showed the refusal in place of the mail (2026-11-06).
     */
    it("does not let the shell's offline refusal out, and asks again when the network is back", async () => {
        const reachability = ref<"online" | "offline" | "connecting">("offline");
        const calls: string[] = [];
        const ctx = {
            core: { reachability },
            onDispose: () => undefined,
            rpc: (request: { containerId: string }) => {
                calls.push(request.containerId);
                if (reachability.value !== "online") {
                    throw new Error("This needs the server, and this machine cannot reach it.");
                }
                return Promise.resolve({ read: 1 });
            },
            log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
        } as unknown as ContainerContext;
        const id = anId();

        expect(() => markRead(ctx, id)).not.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual([id]);

        // Asked again while still offline: it is waiting, not calling.
        markRead(ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual([id]);

        reachability.value = "online";
        await nextTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual([id, id]);
    });
});

/**
 * A read made offline in a window that closed before the network came back used to be lost: the wait
 * belonged to the view. It is written down in this browser and settled by the next view here.
 */
describe("a read owed from a window that has gone", () => {
    const user = { id: "u-owed", displayName: "A", email: "a@example.org" };
    let storage: Map<string, string>;
    beforeEach(() => {
        storage = new Map();
        (globalThis as { localStorage?: unknown }).localStorage = {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
            removeItem: (key: string) => storage.delete(key)
        };
    });
    afterEach(() => {
        delete (globalThis as { localStorage?: unknown }).localStorage;
    });

    function windowWith(online: boolean, calls: string[]) {
        const reachability = ref<"online" | "offline">(online ? "online" : "offline");
        const disposers: (() => void)[] = [];
        const ctx = {
            core: { reachability },
            platform: { user },
            onDispose: (dispose: () => void) => disposers.push(dispose),
            rpc: (request: { containerId: string }) => {
                calls.push(request.containerId);
                if (reachability.value !== "online") {
                    throw new Error("This needs the server, and this machine cannot reach it.");
                }
                return Promise.resolve({ read: 1 });
            },
            log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
        } as unknown as ContainerContext;
        return { ctx, close: () => disposers.forEach((dispose) => dispose()) };
    }

    it("is asked for by the next window, and then is owed no more", async () => {
        const calls: string[] = [];
        const first = windowWith(false, calls);
        const id = anId();
        markRead(first.ctx, id);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(Object.keys(owed(first.ctx))).toEqual([id]);
        first.close();

        const second = windowWith(true, calls);
        settleOwed(second.ctx);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual([id, id]);
        expect(owed(second.ctx)).toEqual({});
    });

    it("drops one that has been owed too long, unasked", async () => {
        const calls: string[] = [];
        const id = anId();
        const { ctx } = windowWith(true, calls);
        storage.set(`note.mail.owedReads.${user.id}`, JSON.stringify({ [id]: Date.now() - OWED_FOR_MS - 1 }));
        settleOwed(ctx);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual([]);
        expect(owed(ctx)).toEqual({});
    });
});

/**
 * The bold row used to wait for IMAP: a login, a `STORE`, a write per message and a recount before
 * anything was pushed. This tab now draws what it asked for as read at once (2026-12-14).
 */
describe("drawn read before the server answers", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("draws the mail and every message it covers read from the moment it is asked", async () => {
        vi.useFakeTimers();
        let release: (() => void) | undefined;
        const { ctx } = fakeCtx(() => new Promise((resolve) => (release = () => resolve({ read: 2 }))));
        const thread = anId();
        const [first, second] = [anId(), anId()];

        markRead(ctx, thread, { covers: [first, second] });

        expect([readHere(thread), readHere(first), readHere(second)]).toEqual([true, true, true]);
        release!();
        await vi.advanceTimersByTimeAsync(HELD_AFTER_MS - 1);
        expect(readHere(first)).toBe(true);
        // By now the service's own rows are here, and they are the truth.
        await vi.advanceTimersByTimeAsync(1);
        expect([readHere(thread), readHere(first), readHere(second)]).toEqual([false, false, false]);
    });

    it("takes the claim back at once when the platform refuses", async () => {
        const { ctx } = fakeCtx(async () => {
            throw forbidden();
        });
        const thread = anId();
        const message = anId();

        markRead(ctx, thread, { covers: [message] });
        expect(readHere(message)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(readHere(message)).toBe(false);
    });

    it("lets the menu's awaited call draw the row read, and undraw it if it fails", async () => {
        const id = anId();
        let reject: ((error: Error) => void) | undefined;
        const asked = drawnRead([id], () => new Promise((_, no) => (reject = no)));
        expect(readHere(id)).toBe(true);

        reject!(new Error("IMAP said no"));
        await expect(asked).rejects.toThrow("IMAP said no");
        expect(readHere(id)).toBe(false);
    });
});

/**
 * A phone woken by a notification tap: the first request fails while the shell still says online,
 * and a conversation on screen asks again only when something under it changes — so it never did.
 */
describe("asking again without being asked", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("sends a failed call again on its own, and draws the mail read throughout", async () => {
        vi.useFakeTimers();
        let failing = true;
        const { ctx, calls } = fakeCtx(async () => {
            if (failing) {
                throw Object.assign(new Error("Bad Gateway"), { status: 502 });
            }
            return { read: 1 };
        });
        const id = anId();

        markRead(ctx, id);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(1);
        expect(readHere(id)).toBe(true);

        failing = false;
        await vi.advanceTimersByTimeAsync(RETRY_SCHEDULE_MS[0]);
        expect(calls).toHaveLength(2);
        expect(readHere(id)).toBe(true);

        // And it stops: one success is the end of it.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(calls).toHaveLength(2);
        expect(readHere(id)).toBe(false);
    });

    it("gives up after the schedule, and the row says what the mailbox says", async () => {
        vi.useFakeTimers();
        const { ctx, calls } = fakeCtx(async () => {
            throw new TypeError("Failed to fetch");
        });
        const id = anId();

        markRead(ctx, id);
        for (const delay of RETRY_SCHEDULE_MS) {
            await vi.advanceTimersByTimeAsync(delay);
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(calls).toHaveLength(RETRY_SCHEDULE_MS.length + 1);
        expect(readHere(id)).toBe(false);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(calls).toHaveLength(RETRY_SCHEDULE_MS.length + 1);
    });

    it("does not stack a second call on a retry that is already waiting", async () => {
        vi.useFakeTimers();
        const { ctx, calls } = fakeCtx(async () => {
            throw Object.assign(new Error("Bad Gateway"), { status: 502 });
        });
        const id = anId();

        markRead(ctx, id);
        await vi.advanceTimersByTimeAsync(0);
        markRead(ctx, id, { now: () => Date.now() + RETRY_AFTER_MS - 1 });
        await vi.advanceTimersByTimeAsync(0);

        expect(calls).toHaveLength(1);
    });
});
