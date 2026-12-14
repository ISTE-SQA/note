import { CONTENTS_LIMIT, type Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import { PermissionRefresh } from "../src/store/permission-refresh.js";

/**
 * A share changed above rows the copy holds (ADR 0103).
 *
 * The server re-sends only the container the grant is on. These are about the two halves the copy
 * owns: noticing that a pushed row's level moved, and reading again — through the guarded batch read —
 * everything held beneath it.
 */
const log = createLogger({ level: "error", console: false });
const id = (n: number) => `01a00000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function container(n: number, permission: Container["permission"], parentId: string | null = null): Container {
    return {
        id: id(n),
        type: "document",
        pluginId: "document",
        parentId,
        sortKey: "a0",
        title: `c${n}`,
        icon: null,
        color: null,
        ownerId: "01a00000-0000-7000-8000-0000000000aa",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission,
        createdAt: "2026-08-17T10:00:00.000Z",
        updatedAt: "2026-08-18T10:00:00.000Z",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

function harness(
    options: {
        held?: Map<string, string | null>;
        beneath?: string[];
        status?: number;
        /** Ids the server answers for. Anything asked about and not in here is left out, as a refusal is. */
        readable?: (id: string) => boolean;
        throws?: boolean;
    } = {}
) {
    const asked: string[] = [];
    const applied: Container[] = [];
    const forgotten: string[] = [];
    const told: string[][] = [];
    const refresh = new PermissionRefresh({
        held: async (ids) => new Map([...(options.held ?? new Map())].filter(([key]) => ids.includes(key))),
        descendants: async (containerId) => [containerId, ...(options.beneath ?? [])],
        fetch: async (path) => {
            asked.push(path);
            if (options.throws) {
                throw new Error("the network went away");
            }
            const ids = decodeURIComponent(new URL(path, "http://x").searchParams.get("ids") ?? "").split(",");
            const items = ids
                .filter((each) => options.readable?.(each) ?? true)
                .map((each) => ({ ...container(1, "edit"), id: each }));
            return { status: options.status ?? 200, body: Buffer.from(JSON.stringify({ items })) };
        },
        apply: async (rows) => {
            applied.push(...rows);
        },
        forget: (containerId) => forgotten.push(containerId),
        forgotten: (ids) => told.push([...ids]),
        log
    });
    return { refresh, asked, applied, forgotten, told };
}

describe("reading a shared subtree again", () => {
    it("names a held row whose level moved, and not a new row or an unchanged one", async () => {
        const { refresh } = harness({
            held: new Map([
                [id(1), "view"],
                [id(2), "edit"]
            ])
        });
        expect(await refresh.changed([container(1, "edit"), container(2, "edit"), container(3, "admin")])).toEqual([
            id(1)
        ]);
    });

    it("reads everything held beneath it through the batch route, in chunks the route accepts", async () => {
        const beneath = Array.from({ length: CONTENTS_LIMIT + 5 }, (_, index) => id(100 + index));
        const { refresh, asked, applied } = harness({ beneath });
        await refresh.refresh([id(1)]);

        expect(asked).toHaveLength(2);
        expect(asked.every((path) => path.startsWith("/api/containers/batch?"))).toBe(true);
        // The granted container came in on the push; it is not asked for again.
        expect(applied.map((row) => row.id).sort()).toEqual([...beneath].sort());
        expect(applied.every((row) => row.permission === "edit")).toBe(true);
    });

    it("stops, and writes nothing, when the server does not answer", async () => {
        const { refresh, applied } = harness({ beneath: [id(5)], status: 503 });
        await refresh.refresh([id(1)]);
        expect(applied).toEqual([]);
    });
});

/**
 * A container this account may no longer read at all (M7, the 2026-09-17 review; ADR 0103).
 *
 * The server names it — a move, or a share withdrawn — because nothing else ever will: the row is
 * still there, in somebody else's tree, so no removal and no feed page mentions it.
 */
describe("a container the server says is no longer readable", () => {
    it("forgets it and everything held beneath it, and keeps what is still readable another way", async () => {
        const stillShared = id(201);
        const { refresh, applied, forgotten } = harness({
            beneath: [id(200), stillShared],
            // The descendant is shared in its own right, so the batch read answers for it.
            readable: (each) => each === stillShared
        });

        await refresh.withdraw([id(1)]);

        // The container itself, on the server's word, and the descendant the answer left out.
        expect(forgotten).toEqual([id(1), id(200)]);
        expect(applied.map((row) => row.id)).toEqual([stillShared]);
    });

    it("forgets nothing beneath it when the read does not get an answer", async () => {
        for (const failing of [{ status: 503 }, { throws: true }]) {
            const { refresh, applied, forgotten } = harness({ beneath: [id(200), id(201)], ...failing });
            await refresh.withdraw([id(1)]);
            // Only the id the server named. A request that failed says nothing about who may read what,
            // and the reconnect sweep asks again.
            expect(forgotten).toEqual([id(1)]);
            expect(applied).toEqual([]);
            refresh.stop();
        }
    });

    /*
     * L34 (the 14 December review): the withdrawal is pushed once, and a read that failed then was
     * never tried again while the socket stayed up — so what was beneath the withdrawn container stayed
     * readable until the next reconnect's sweep, which on a stable connection can be days.
     */
    describe("when the read fails", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        it("asks again, backing off, until it is answered", async () => {
            const failing: { status?: number } = { status: 503 };
            const { refresh, asked, forgotten } = harness(
                Object.assign(failing, { beneath: [id(200), id(201)], readable: (each: string) => each === id(201) })
            );
            await refresh.withdraw([id(1)]);
            expect(asked).toHaveLength(1);

            await vi.advanceTimersByTimeAsync(5_000);
            expect(asked).toHaveLength(2);
            // Still failing: the next try waits twice as long.
            await vi.advanceTimersByTimeAsync(9_000);
            expect(asked).toHaveLength(2);
            failing.status = 200;
            await vi.advanceTimersByTimeAsync(1_000);
            expect(asked).toHaveLength(3);
            expect(forgotten).toEqual([id(1), id(200)]);

            // Answered: nothing more is owed.
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(asked).toHaveLength(3);
        });

        it("asks nothing more once the copy has closed", async () => {
            const { refresh, asked } = harness({ beneath: [id(200)], status: 503 });
            await refresh.withdraw([id(1)]);
            refresh.stop();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(asked).toHaveLength(1);
        });
    });

    it("costs no request for an id this copy never held", async () => {
        // The server cannot know who held it, so it tells every reader who cannot read it (ADR 0103).
        const { refresh, asked, forgotten } = harness({ beneath: [] });
        await refresh.withdraw([id(9)]);
        expect(asked).toEqual([]);
        expect(forgotten).toEqual([id(9)]);
    });
});

/**
 * The reconnect sweep's half (ADR 0103): held rows this account does not own, asked about in batches.
 */
describe("verifying rows this account does not own", () => {
    it("keeps what the answer carries, forgets what it leaves out, and says it was answered", async () => {
        const { refresh, applied, forgotten } = harness({ readable: (each) => each === id(300) });
        const answered = await refresh.verify([id(300), id(301)]);
        expect(answered).toBe(true);
        expect(applied.map((row) => row.id)).toEqual([id(300)]);
        expect(forgotten).toEqual([id(301)]);
    });

    it("forgets nothing, and says so, when the server does not answer", async () => {
        const { refresh, forgotten, told } = harness({ status: 500 });
        expect(await refresh.verify([id(300), id(301)])).toBe(false);
        expect(forgotten).toEqual([]);
        expect(told).toEqual([]);
    });

    /*
     * No frame from the server names a revoke made while this machine was away, so the windows hear
     * it from here — once per batch, only the ids left out, and only after the copy forgot them.
     */
    it("tells the windows which ids it forgot, once per batch, and nothing about what it kept", async () => {
        const ids = Array.from({ length: CONTENTS_LIMIT + 2 }, (_, index) => id(500 + index));
        const kept = new Set(ids.slice(1, -1));
        const { refresh, forgotten, told } = harness({ readable: (each) => kept.has(each) });
        await refresh.verify(ids);
        expect(told).toEqual([[ids[0]], [ids[ids.length - 1]]]);
        expect(forgotten).toEqual(told.flat());
    });

    it("asks in batches the route accepts", async () => {
        const ids = Array.from({ length: CONTENTS_LIMIT + 1 }, (_, index) => id(400 + index));
        const { refresh, asked } = harness({});
        await refresh.verify(ids);
        expect(asked).toHaveLength(2);
    });
});
