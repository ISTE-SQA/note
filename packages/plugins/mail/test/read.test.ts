import { markRead } from "../src/lib/read";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it } from "vitest";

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
            throw new Error("You may not edit that container");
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
                throw new Error("You may not edit that container");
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
});
