import { flattenTree } from "@/components/sidebar/flatten";
import { ensureChildren, expanded, loadingChildren } from "@/state/containers";
import type { Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The walk the virtualised sidebar windows over. What it has to get right is what the recursive
 * component used to get right by being recursive: which lines exist, in which order, at which depth —
 * including the placeholder lines that belong to a level rather than to a container.
 */

/** What the store would have fetched, per parent. Filled by {@link children} before each walk. */
const listings = new Map<string, Container[]>();

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: async (parentId: string) => ({ items: listings.get(parentId) ?? [], nextCursor: null })
    },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {}, state: { value: "open" } } }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function container(id: string, parentId: string | null, extra: Partial<Container> = {}): Container {
    return {
        id,
        type: "directory",
        pluginId: "dev.note.directory",
        parentId,
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "owner",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
        deletedAt: null,
        ...extra
    };
}

/** Puts a parent's children into the store through the path the sidebar itself uses. */
async function children(parentId: string, items: Container[]): Promise<void> {
    listings.set(parentId, items);
    await ensureChildren(parentId);
}

/**
 * The store is a module-level singleton and `ensureChildren` deliberately never re-fetches a parent
 * it has already loaded, so an id used in one test is poisoned for the next. Each test gets its own.
 */
let run = 0;
beforeEach(() => {
    listings.clear();
    run += 1;
});
const uid = (name: string): string => `${name}-${run}`;
/** The key `flattenTree` builds for a line, from the row ids on the way down to it. */
const key = (...names: string[]): string => names.map((name) => `/${uid(name)}`).join("");

afterEach(() => {
    expanded.clear();
    loadingChildren.clear();
});

describe("flattenTree", () => {
    it("yields a shut level as one line", () => {
        const a = container(uid("a"), uid("home"));
        expect(flattenTree([a]).map((row) => row.key)).toEqual([key("a")]);
    });

    it("yields an open level's children after it, one deeper", async () => {
        const a = container(uid("a"), uid("home"));
        await children(uid("a"), [container(uid("a1"), uid("a")), container(uid("a2"), uid("a"))]);
        expanded.add(uid("a"));

        expect(flattenTree([a]).map((row) => [row.kind, row.key, row.depth])).toEqual([
            ["row", key("a"), 0],
            ["row", key("a", "a1"), 1],
            ["row", key("a", "a2"), 1]
        ]);
    });

    it("gives an open, empty level a line of its own, because that line takes the drop", async () => {
        const a = container(uid("a"), uid("home"));
        await children(uid("a"), []);
        expanded.add(uid("a"));

        const rows = flattenTree([a]);
        expect(rows[1]).toMatchObject({ kind: "empty", depth: 1, parentId: uid("a") });
    });

    it("shows a level still loading as pending rather than as empty", async () => {
        const a = container(uid("a"), uid("home"));
        await children(uid("a"), []);
        expanded.add(uid("a"));
        loadingChildren.add(uid("a"));

        expect(flattenTree([a])[1]).toMatchObject({ kind: "pending", depth: 1, parentId: uid("a") });
    });

    it("follows a link to its target's children without opening the target's own row", async () => {
        const link = container(uid("link"), "home", { linkTo: uid("target") });
        await children(uid("target"), [container(uid("t1"), uid("target"))]);
        expanded.add(uid("link"));

        expect(flattenTree([link]).map((row) => row.key)).toEqual([key("link"), key("link", "t1")]);
    });

    it("tells two rows for one container apart, so their state does not follow each other", async () => {
        const first = container(uid("one"), "home", { linkTo: uid("target") });
        const second = container(uid("two"), "home", { linkTo: uid("target") });
        await children(uid("target"), [container(uid("t1"), uid("target"))]);
        expanded.add(uid("one"));
        expanded.add(uid("two"));

        expect(flattenTree([first, second]).map((row) => row.key)).toEqual([
            key("one"),
            key("one", "t1"),
            key("two"),
            key("two", "t1")
        ]);
    });

    it("stops rather than walking forever when a link names one of its own ancestors", async () => {
        const a = container(uid("a"), uid("home"));
        const loop = container(uid("loop"), uid("a"), { linkTo: uid("a") });
        await children(uid("a"), [loop]);
        expanded.add(uid("a"));
        expanded.add(uid("loop"));

        expect(flattenTree([a]).map((row) => row.key)).toEqual([key("a"), key("a", "loop")]);
    });

    it("walks depth first, so a nested level's rows come before its parent's next sibling", async () => {
        const a = container(uid("a"), uid("home"));
        const b = container(uid("b"), uid("home"));
        await children(uid("a"), [container(uid("a1"), uid("a"))]);
        await children(uid("a1"), [container(uid("a1x"), uid("a1"))]);
        expanded.add(uid("a"));
        expanded.add(uid("a1"));

        expect(flattenTree([a, b]).map((row) => [row.key, row.depth])).toEqual([
            [key("a"), 0],
            [key("a", "a1"), 1],
            [key("a", "a1", "a1x"), 2],
            [key("b"), 0]
        ]);
    });
});
