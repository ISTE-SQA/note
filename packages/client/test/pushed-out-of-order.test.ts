import "@/state/containers";
import { cache, containersById } from "@/state/containers/cache";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";

/**
 * Rows that reach a window out of order keep the newer one (2026-12-14).
 *
 * A live push carries no watermark, and a catch-up page read before a change can be delivered after
 * that change's live frame. Applied as they came, the page's older copy went back over the newer row
 * and stayed there — a rename undone on screen with nothing to say so. The row's `rev` orders them.
 */

const { listeners } = vi.hoisted(() => ({ listeners: new Set<(message: unknown) => void>() }));

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: async () => ({ items: [], nextCursor: null }),
        listRoots: async () => [],
        getContainer: async () => undefined,
        getContainers: async () => new Map()
    },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        state: { value: "open" },
        on: (listener: (message: unknown) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    }
}));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function row(title: string, rev: number | undefined, extra: Partial<Container> = {}): Container {
    return {
        id: "019f0000-0000-7000-8000-0000000000aa",
        type: "document",
        pluginId: "dev.note.document",
        parentId: null,
        sortKey: "a",
        title,
        icon: null,
        color: null,
        ownerId: "owner",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...(rev !== undefined && { rev }),
        ...extra
    };
}

/** A pushed frame, live (`watermark: 0`) or a catch-up page. */
function push(rows: Container[], watermark: number): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows,
            removed: [],
            documents: [],
            references: [],
            watermark,
            complete: true,
            ...(watermark === 0 && { live: true })
        });
    }
}

const held = () => containersById.get("019f0000-0000-7000-8000-0000000000aa");

afterEach(() => {
    containersById.clear();
});

describe("rows arriving out of order", () => {
    it("keeps a live row over a catch-up page's older copy of it", () => {
        cache(row("before", 10));
        push([row("renamed", 12)], 0);
        // The page was read at rev 10's state, and is delivered after the rename's live frame.
        push([row("before", 10)], 11);

        expect(held()?.title).toBe("renamed");
        expect(held()?.rev).toBe(12);
    });

    it("does not forget a row on an older copy's word that it was deleted", () => {
        cache(row("restored", 20));
        push([row("trashed", 18, { deletedAt: new Date(0).toISOString() })], 19);

        expect(held()?.title).toBe("restored");
    });

    it("refuses an older revision whichever road it comes by, a listing's answer as much as a push", () => {
        cache(row("newer", 30));
        cache(row("older", 29));

        expect(held()?.title).toBe("newer");
    });

    it("applies the same revision again: a grant moves the permission and not the rev", () => {
        cache(row("shared", 40, { permission: "view" }));
        push([row("shared", 40, { permission: "edit" })], 0);

        expect(held()?.permission).toBe("edit");
    });

    it("applies a newer revision, and a row that cannot say which it is, as it always did", () => {
        cache(row("one", 50));
        push([row("two", 51)], 0);
        expect(held()?.title).toBe("two");

        // An older server sends no `rev`: the row applies, and the next one is compared against nothing.
        push([row("three", undefined)], 0);
        expect(held()?.title).toBe("three");
        push([row("four", 49)], 60);
        expect(held()?.title).toBe("four");
    });
});
