import { CONTENTS_LIMIT, type Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { PermissionRefresh } from "../src/store/permission-refresh.js";

/**
 * A share changed above rows the copy holds (ADR 0158).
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

function harness(options: { held?: Map<string, string | null>; beneath?: string[]; status?: number } = {}) {
    const asked: string[] = [];
    const applied: Container[] = [];
    const refresh = new PermissionRefresh({
        held: async (ids) => new Map([...(options.held ?? new Map())].filter(([key]) => ids.includes(key))),
        descendants: async (containerId) => [containerId, ...(options.beneath ?? [])],
        fetch: async (path) => {
            asked.push(path);
            const ids = decodeURIComponent(new URL(path, "http://x").searchParams.get("ids") ?? "").split(",");
            const items = ids.map((each) => ({ ...container(1, "edit"), id: each }));
            return { status: options.status ?? 200, body: Buffer.from(JSON.stringify({ items })) };
        },
        apply: async (rows) => {
            applied.push(...rows);
        },
        log
    });
    return { refresh, asked, applied };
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
