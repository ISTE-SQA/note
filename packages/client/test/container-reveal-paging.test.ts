import { loadPathTo, toggleExpanded } from "@/state/containers";
import { childrenOf } from "@/state/containers/cache";
import { hasMoreChildren, loadRoots } from "@/state/containers/levels";
import { ensureContainer, loadAncestors } from "@/state/containers/lookup";
import { resetContainers } from "@/state/containers/sync";
import type { Container, ContainerPage } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * **Reaching a row that is not on the first page of its level** (`loadPathTo`).
 *
 * A level arrives one page at a time and the next page is fetched when a reader scrolls near the end
 * of the one in hand. A reveal does no scrolling: it opens the levels and then waits for a row, so a
 * container six hundred siblings down used to open its folder correctly and highlight nothing.
 *
 * The page here is deliberately tiny. What is under test is the walk, not the number.
 */
const { requests } = vi.hoisted(() => ({ requests: [] as string[] }));

const PAGE = 3;
const rows = new Map<string, Container>();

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
        ownerId: "me",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null,
        ...extra
    } as Container;
}

/** A level, paged the way the server pages one: `after` is the last id of the page before. */
function page(parentId: string, after: string | undefined): ContainerPage {
    const level = [...rows.values()]
        .filter((row) => row.parentId === parentId)
        .sort((left, right) => left.sortKey.localeCompare(right.sortKey));
    const from = after ? level.findIndex((row) => row.id === after) + 1 : 0;
    const items = level.slice(from, from + PAGE);
    const last = items.at(-1);
    return { items, nextCursor: last && from + PAGE < level.length ? last.id : null };
}

vi.mock("@/state/auth", () => ({
    api: {
        listRoots: async () => [...rows.values()].filter((row) => row.parentId === null),
        listChildren: async (id: string, options: { after?: string } = {}): Promise<ContainerPage> => {
            requests.push(`children:${id}${options.after ? `@${options.after}` : ""}`);
            return page(id, options.after);
        },
        getContainers: async (ids: readonly string[]) =>
            new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : []))),
        getContainer: async (id: string) => rows.get(id) ?? Promise.reject(new Error("not found"))
    },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return {
        connection: { on: () => () => {}, state: ref("open"), scope: ref(undefined), send: () => {} }
    };
});
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * What `auto-reveal` does on a tab switch, less the scrolling: the row and its ancestors are fetched
 * by id — a level nobody has listed knows nothing about either — and then the levels are filled in.
 */
async function reach(id: string): Promise<void> {
    await ensureContainer(id);
    await loadAncestors(id);
    await loadPathTo(id);
}

beforeEach(() => {
    resetContainers();
    rows.clear();
    requests.length = 0;
    rows.set("home", container("home", null, { hasChildren: true }));
    rows.set("big", container("big", "home", { hasChildren: true }));
    for (let index = 0; index < 8; index += 1) {
        const id = `row-${index}`;
        rows.set(id, container(id, "big"));
    }
});

afterEach(() => {
    resetContainers();
});

describe("paging down to a revealed row", () => {
    it("takes page after page of a level until it holds the row, and stops there", async () => {
        await loadRoots();
        toggleExpanded("big");
        await settle();
        expect(childrenOf("big").map((row) => row.id)).toEqual(["row-0", "row-1", "row-2"]);

        await reach("row-5");

        expect(childrenOf("big").map((row) => row.id)).toEqual(["row-0", "row-1", "row-2", "row-3", "row-4", "row-5"]);
        // The level is not exhausted: what is past the row nobody has asked to see is still nobody's.
        expect(hasMoreChildren("big")).toBe(true);
        // Two requests, not three: the page that brings the row is the last one asked for.
        expect(requests.filter((request) => request.startsWith("children:big"))).toEqual([
            "children:big",
            "children:big@row-2"
        ]);
    });

    it("waits for the listing a reveal has just set going rather than asking again", async () => {
        await loadRoots();
        await ensureContainer("row-1");
        // No `settle`: this is what a reveal does — open the level and walk down it in the same tick,
        // while the level's own first page is still in flight.
        toggleExpanded("big");
        await loadPathTo("row-1");

        expect(childrenOf("big").map((row) => row.id)).toEqual(["row-0", "row-1", "row-2"]);
        expect(requests.filter((request) => request.startsWith("children:big"))).toEqual(["children:big"]);
    });

    it("gives up at the end of a level that does not hold the row", async () => {
        // Known to the tab and gone from the level: deleted, moved, or no longer readable. The walk
        // has to end at the end of the level rather than at its own cap.
        rows.set("row-gone", container("row-gone", "big"));
        await loadRoots();
        await ensureContainer("row-gone");
        rows.delete("row-gone");
        toggleExpanded("big");
        await settle();

        await loadPathTo("row-gone");

        expect(hasMoreChildren("big")).toBe(false);
        expect(requests.filter((request) => request.startsWith("children:big"))).toHaveLength(3);
    });

    it("pages every level on the way down, not only the last one", async () => {
        // The folder itself is the sixth thing in the top level, so the row's own level is not the
        // only one whose first page it is missing from.
        for (let index = 0; index < 6; index += 1) {
            rows.set(`top-${index}`, container(`top-${index}`, "home"));
        }
        rows.set("big", container("big", "home", { hasChildren: true, sortKey: "z" }));

        await loadRoots();
        expect(childrenOf("home").map((row) => row.id)).toEqual(["top-0", "top-1", "top-2"]);

        await ensureContainer("row-4");
        await loadAncestors("row-4");
        toggleExpanded("big");
        await loadPathTo("row-4");

        expect(childrenOf("home").map((row) => row.id)).toContain("big");
        expect(childrenOf("big").map((row) => row.id)).toContain("row-4");
    });
});
