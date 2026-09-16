import {
    childrenOf,
    containersById,
    findContainer,
    findContainers,
    listChildrenPage,
    loadRoots,
    resetContainers,
    toggleExpanded,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { ApiRequestError } from "@/lib/api";
import type * as ApiModule from "@/lib/api";
import type { Container, ContainerPage } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A desktop window's tree, drawn from the copy first and then from the server (ADR 0172).
 *
 * The fake API stands in for the local origin: asked copy-first, it answers out of `copy` and marks the
 * value the way `lib/api.ts` does for an answer carrying `x-note-from-copy`; asked plainly, it is the
 * server, held behind `gate` so a test can look at the tree between the two answers.
 */
const { early, requests, toastError } = vi.hoisted(() => ({
    early: new WeakSet<object>(),
    requests: [] as string[],
    toastError: vi.fn()
}));

const copy = new Map<string, Container>();
const server = new Map<string, Container>();
/** Levels the copy holds in full; any other level is a question it cannot answer. */
const copyLevels = new Set<string>();
let gate: Promise<void> = Promise.resolve();
let serverDown = false;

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

function marked<T extends object>(value: T): T {
    early.add(value);
    return value;
}

async function fromServer<T>(label: string, answer: () => T): Promise<T> {
    requests.push(label);
    await gate;
    if (serverDown) {
        throw new ApiRequestError("network", "Cannot reach the server", 0);
    }
    return answer();
}

const levelIn = (rows: Map<string, Container>, id: string) => [...rows.values()].filter((row) => row.parentId === id);
const ids = (rows: readonly Container[]) => rows.map((row) => row.id);

vi.mock("@/lib/api", async (importOriginal) => ({
    ...(await importOriginal<typeof ApiModule>()),
    answeredFromCopy: (value: unknown) => typeof value === "object" && value !== null && early.has(value)
}));
vi.mock("@/state/auth", () => ({
    api: {
        listRoots: async (read: { copyFirst?: boolean } = {}) => {
            if (read.copyFirst && copy.size > 0) {
                requests.push("roots:copy");
                return marked([...copy.values()].filter((row) => row.parentId === null));
            }
            return fromServer("roots", () => [...server.values()].filter((row) => row.parentId === null));
        },
        listChildren: async (id: string, options: { copyFirst?: boolean } = {}): Promise<ContainerPage> => {
            if (options.copyFirst && copyLevels.has(id)) {
                requests.push(`children:${id}:copy`);
                return marked({ items: levelIn(copy, id), nextCursor: null });
            }
            return fromServer(`children:${id}`, () => ({ items: levelIn(server, id), nextCursor: null }));
        },
        getContainers: async (ids: readonly string[], read: { copyFirst?: boolean } = {}) => {
            const pick = (rows: Map<string, Container>) =>
                new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])));
            if (read.copyFirst && ids.some((id) => copy.has(id))) {
                requests.push(`batch:${ids.join(",")}:copy`);
                return marked(pick(copy));
            }
            return fromServer(`batch:${ids.join(",")}`, () => pick(server));
        },
        getContainer: async (id: string) =>
            fromServer(`get:${id}`, () => {
                const row = server.get(id);
                if (!row) {
                    throw new ApiRequestError("not_found", "Not found", 404);
                }
                return row;
            })
    },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return { connection: { on: () => () => {}, state: ref("open"), scope: ref(undefined), send: () => {} } };
});
vi.mock("vue-sonner", () => ({ toast: { error: toastError, success: () => {} } }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Holds the server's answers until the returned function is called. */
function holdTheServer(): () => Promise<void> {
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    return async () => {
        release();
        await settle();
        await settle();
    };
}

function both(row: Container): void {
    copy.set(row.id, row);
    server.set(row.id, row);
}

beforeEach(() => {
    resetContainers();
    copy.clear();
    server.clear();
    copyLevels.clear();
    requests.length = 0;
    toastError.mockClear();
    gate = Promise.resolve();
    serverDown = false;

    both(container("home", null, { hasChildren: true }));
    both(container("projects", "home", { hasChildren: true }));
    both(container("spec", "projects"));
    copy.set("old", container("old", "home"));
    server.set("fresh", container("fresh", "home"));
    copyLevels.add("home");
});

afterEach(() => {
    resetContainers();
});

describe("a desktop window's tree, copy first", () => {
    it("draws the top level out of the copy before the server has said anything", async () => {
        const release = holdTheServer();
        await loadRoots();

        expect(topLevel.value.map((row) => row.id)).toEqual(["old", "projects"]);
        expect(topLevelPending.value).toBe(false);
        expect(requests).toEqual(["roots:copy", "children:home:copy", "children:home", "roots"]);
        await release();
    });

    it("then replaces it with the server's level, taking away what the server no longer has", async () => {
        const release = holdTheServer();
        await loadRoots();
        await release();

        expect(topLevel.value.map((row) => row.id)).toEqual(["fresh", "projects"]);
        expect(containersById.has("old")).toBe(false);
    });

    it("leaves the copy's level standing, with no toast, when the server cannot be reached", async () => {
        serverDown = true;
        await loadRoots();
        await settle();

        expect(topLevel.value.map((row) => row.id)).toEqual(["old", "projects"]);
        expect(toastError).not.toHaveBeenCalled();
    });

    it("asks the server for the roots when the copy does not hold this account's own", async () => {
        // Somebody else's root only: a copy like that drew "Nothing here yet" for good.
        copy.delete("home");
        copy.set("theirs", container("theirs", null, { ownerId: "somebody" }));

        await loadRoots();
        await settle();

        expect(requests.slice(0, 3)).toEqual(["roots:copy", "roots", "children:home:copy"]);
        expect(topLevel.value.map((row) => row.id)).toEqual(["fresh", "projects"]);
    });

    it("waits for the server, asking once, for a level the copy does not hold", async () => {
        await loadRoots();
        await settle();
        requests.length = 0;

        toggleExpanded("projects");
        await settle();
        expect(childrenOf("projects").map((row) => row.id)).toEqual(["spec"]);
        expect(requests).toEqual(["children:projects"]);
    });

    it("forgets a container the copy found and the server no longer lets this reader see", async () => {
        copy.set("revoked", container("revoked", "elsewhere"));
        const release = holdTheServer();

        expect((await findContainer("revoked"))?.id).toBe("revoked");
        expect(containersById.has("revoked")).toBe(true);
        await release();
        expect(containersById.has("revoked")).toBe(false);
    });

    /**
     * The listing every plugin and the pane are handed (ADR 0173). Unlike the sidebar's own levels,
     * this one cannot apply the server's answer itself — the caller holds the page — so the second
     * answer is handed over through `onUpdate`, and only to a caller that asked for it.
     */
    it("draws a plugin's listing from the copy and hands over the server's page behind it", async () => {
        const pages: string[][] = [];
        const release = holdTheServer();

        // A page is the server's own order, kept as it came — these are the fake's rows, not sorted.
        const page = await listChildrenPage("home", { limit: 500, onUpdate: (fresh) => pages.push(ids(fresh.items)) });
        expect(ids(page.items)).toEqual(["projects", "old"]);
        expect(pages).toEqual([]);

        await release();
        expect(pages).toEqual([["projects", "fresh"]]);
    });

    it("asks the server only, once, for a listing whose caller cannot take a second answer", async () => {
        const page = await listChildrenPage("home", { limit: 500 });

        expect(ids(page.items)).toEqual(["projects", "fresh"]);
        expect(requests).toEqual(["children:home"]);
    });

    it("reads the server, not the copy, when a listing is asked for again after an update", async () => {
        await listChildrenPage("home", { limit: 500, onUpdate: () => {} });
        await settle();
        requests.length = 0;

        // What a view does with an update is read again; a second answer out of the copy here would
        // differ again, update again, and never settle.
        await listChildrenPage("home", { limit: 500, onUpdate: () => {} });
        expect(requests).toEqual(["children:home"]);
    });

    it("waits for the server's whole answer when the copy knows only some of a batch", async () => {
        server.set("shared-with-me", container("shared-with-me", "elsewhere"));

        const found = await findContainers(["spec", "shared-with-me"]);
        expect([...found.keys()].sort()).toEqual(["shared-with-me", "spec"]);
        expect(requests).toEqual(["batch:spec,shared-with-me:copy", "batch:spec,shared-with-me"]);
    });
});
