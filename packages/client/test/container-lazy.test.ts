import { toggleExpanded } from "@/state/containers";
import { childrenOf, containersById, isExpandable, roots, topLevel } from "@/state/containers/cache";
import { listChildrenPage, loadRoots } from "@/state/containers/levels";
import { containerPresence, findContainer, findContainers } from "@/state/containers/lookup";
import { resetContainers } from "@/state/containers/sync";
import type { Container, ContainerPage } from "@note/protocol";
import { effectScope, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tree, loaded on demand (Note.md §6.2, ADR 0135).
 *
 * What these pin is the shape of the requests: the roots and the one level under this account's own
 * root on mount, a level when it is opened and not before, a lookup through the batch route so that
 * "not yours" is an absence rather than a 404, and a pushed row that an embed on screen is waiting for.
 */
const { listeners, requests } = vi.hoisted(() => ({
    listeners: [] as ((message: unknown) => void)[],
    requests: [] as string[]
}));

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

function levelOf(parentId: string): Container[] {
    return [...rows.values()].filter((row) => row.parentId === parentId);
}

vi.mock("@/state/auth", () => ({
    api: {
        listRoots: async () => {
            requests.push("roots");
            return [...rows.values()].filter((row) => row.parentId === null);
        },
        listChildren: async (id: string, options: { query?: string } = {}): Promise<ContainerPage> => {
            requests.push(`children:${id}${options.query ? `?${options.query}` : ""}`);
            return { items: levelOf(id), nextCursor: null };
        },
        getContainers: async (ids: readonly string[]) => {
            requests.push(`batch:${ids.join(",")}`);
            return new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])));
        },
        getContainer: async (id: string) => {
            requests.push(`get:${id}`);
            const row = rows.get(id);
            if (!row) {
                throw new Error("not found");
            }
            return row;
        }
    },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return {
        connection: {
            on: (listener: (message: unknown) => void) => {
                listeners.push(listener);
                return () => {};
            },
            state: ref("open"),
            scope: ref(undefined),
            send: () => {}
        }
    };
});
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function push(pushed: Container[]): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows: pushed,
            removed: [],
            documents: [],
            watermark: 0,
            complete: true
        });
    }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    resetContainers();
    rows.clear();
    requests.length = 0;
    rows.set("home", container("home", null, { hasChildren: true }));
    rows.set("projects", container("projects", "home", { hasChildren: true }));
    rows.set("notes", container("notes", "home"));
    rows.set("spec", container("spec", "projects"));
    rows.set("shared", container("shared", null, { ownerId: "somebody" }));
});

afterEach(() => {
    resetContainers();
});

describe("a tree loaded on demand", () => {
    it("lists the roots and the level under this account's own root, and nothing deeper", async () => {
        await loadRoots();

        expect(roots.value.map((root) => root.id)).toEqual(["home", "shared"]);
        expect(topLevel.value.map((row) => row.id)).toEqual(["notes", "projects"]);
        expect(requests).toEqual(["roots", "children:home"]);
        // The rows under Projects are nobody's business until Projects is opened.
        expect(containersById.has("spec")).toBe(false);
    });

    it("lists a level when it is opened, and only once", async () => {
        await loadRoots();
        toggleExpanded("projects");
        await settle();
        toggleExpanded("projects");
        toggleExpanded("projects");
        await settle();

        expect(childrenOf("projects").map((row) => row.id)).toEqual(["spec"]);
        expect(requests.filter((request) => request === "children:projects")).toHaveLength(1);
    });

    it("does not list the roots again for a second caller", async () => {
        await loadRoots();
        await loadRoots();
        expect(requests.filter((request) => request === "roots")).toHaveLength(1);
    });

    it("looks a container up through the batch route, so a stranger's is absent rather than a 404", async () => {
        expect((await findContainer("spec"))?.id).toBe("spec");
        expect(await findContainer("somebody-elses")).toBeUndefined();
        expect(requests).toEqual(["batch:spec", "batch:somebody-elses"]);
    });

    it("asks for many containers in one request, and only for the ones it does not hold", async () => {
        await loadRoots();
        const found = await findContainers(["projects", "spec", "missing"]);

        expect([...found.keys()].sort()).toEqual(["projects", "spec"]);
        expect(requests.at(-1)).toBe("batch:spec,missing");
    });

    it("hands a plugin the server's page, and keeps the rows it carried", async () => {
        const page = await listChildrenPage("projects", { query: "sp" });

        expect(page.items.map((row) => row.id)).toEqual(["spec"]);
        expect(requests).toEqual(["children:projects?sp"]);
        expect(containersById.has("spec")).toBe(true);
    });
});

describe("pushed rows", () => {
    it("ignores a row whose level nobody opened, but gives its known parent a chevron", async () => {
        await loadRoots();
        rows.set("notes", container("notes", "home", { hasChildren: false }));
        push([container("draft", "notes")]);

        expect(containersById.has("draft")).toBe(false);
        expect(containersById.get("notes")?.hasChildren).toBe(true);
    });

    it("puts a row into a level that is open", async () => {
        await loadRoots();
        push([container("archive", "home")]);
        expect(topLevel.value.map((row) => row.id)).toEqual(["archive", "notes", "projects"]);
    });
});

/**
 * A row whose level this window never opened draws its chevron from its own `hasChildren`, and a live
 * change pushes only the container it is about — so a parent that lost its last child went on
 * offering to open onto nothing until a reload. Reported 2026-09-21, as a document's heading whose
 * one picture was moved under another heading.
 */
describe("a container whose last child leaves", () => {
    it("stops offering to open once the server says it is empty", async () => {
        await loadRoots();
        // Held without its level being listed, as an embed on screen holds the picture it draws.
        await findContainer("spec");
        expect(isExpandable(containersById.get("projects")!)).toBe(true);

        rows.set("spec", container("spec", "notes"));
        rows.set("projects", container("projects", "home", { hasChildren: false }));
        push([rows.get("spec")!]);
        await settle();

        expect(isExpandable(containersById.get("projects")!)).toBe(false);
        expect(requests.at(-1)).toBe("batch:projects");
    });

    it("asks nothing about a parent whose level it has open, whose listing already says", async () => {
        await loadRoots();
        toggleExpanded("projects");
        await settle();
        requests.length = 0;

        push([container("spec", "notes")]);
        await settle();

        expect(requests).toEqual([]);
        toggleExpanded("projects");
        expect(isExpandable(containersById.get("projects")!)).toBe(false);
    });
});

describe("an embed's presence", () => {
    it("is present for a container the lookup finds", async () => {
        const scope = effectScope();
        const presence = scope.run(() => containerPresence("spec"))!;
        await settle();
        expect(presence.value).toBe("present");
        scope.stop();
    });

    /**
     * `/table` in a document, seen from a second window: the embed's text can arrive before the row, so
     * the card is told "not there" — and must change its mind when the pushed row lands, even though
     * nobody has opened the level it belongs to.
     */
    it("changes its mind when the row it was told is absent is pushed", async () => {
        const scope = effectScope();
        const presence = scope.run(() => containerPresence("table"))!;
        await settle();
        expect(presence.value).toBe("absent");

        push([container("table", "spec")]);
        await nextTick();
        expect(presence.value).toBe("present");
        scope.stop();
    });

    /**
     * A container in the reader's own trash is not a container the reader may not see, and an embed
     * of one that is on its way back out — which is what an undo does (ADR 0011) — must not be told
     * the vaguest of the three answers. Safe to distinguish because the row only arrives here at all
     * if this reader may read it.
     */
    it("tells a container in the trash from one that is not there", async () => {
        rows.set("binned", container("binned", "spec", { deletedAt: new Date(0).toISOString() }));
        const scope = effectScope();
        const presence = scope.run(() => containerPresence("binned"))!;
        await settle();

        expect(presence.value).toBe("trashed");
        // And it is not put in the store on the way: the tree holds what can be drawn.
        expect(containersById.has("binned")).toBe(false);
        scope.stop();
    });

    it("stops holding pushed rows for an embed once nothing is drawing it", async () => {
        const scope = effectScope();
        scope.run(() => containerPresence("table"));
        await settle();
        scope.stop();

        push([container("table", "spec")]);
        expect(containersById.has("table")).toBe(false);
    });
});
