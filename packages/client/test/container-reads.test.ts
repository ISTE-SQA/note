import {
    childrenOf,
    findContainers,
    listChildrenPage,
    loadRoots,
    resetContainers,
    toggleExpanded,
    topLevel
} from "@/state/containers";
import { ApiClient, answeredFromCopy, answeringOffline } from "@/lib/api";
import type { Container, ContainerPage } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * **One read per question** (ADR 0219).
 *
 * A container read is answered by whoever holds the data — a desktop window's copy when it has the
 * answer in full, the server otherwise — and what changes afterwards is pushed. So the shell asks
 * once and does not ask again behind the answer: these tests count the requests.
 */
const { requests, pending } = vi.hoisted(() => ({
    requests: [] as string[],
    pending: { gate: Promise.resolve() as Promise<void> }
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

async function answer<T>(label: string, value: () => T): Promise<T> {
    requests.push(label);
    await pending.gate;
    return value();
}

const levelOf = (id: string) => [...rows.values()].filter((row) => row.parentId === id);

vi.mock("@/state/auth", () => ({
    api: {
        listRoots: async () => answer("roots", () => [...rows.values()].filter((row) => row.parentId === null)),
        listChildren: async (id: string): Promise<ContainerPage> =>
            answer(`children:${id}`, () => ({ items: levelOf(id), nextCursor: null })),
        getContainers: async (ids: readonly string[]) =>
            answer(
                `batch:${ids.join(",")}`,
                () => new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])))
            ),
        getContainer: async (id: string) => answer(`get:${id}`, () => rows.get(id)!)
    },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return { connection: { on: () => () => {}, state: ref("open"), scope: ref(undefined), send: () => {} } };
});
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    resetContainers();
    rows.clear();
    requests.length = 0;
    pending.gate = Promise.resolve();
    rows.set("home", container("home", null, { hasChildren: true }));
    rows.set("projects", container("projects", "home", { hasChildren: true }));
    rows.set("spec", container("spec", "projects"));
});

afterEach(() => {
    resetContainers();
});

describe("the tree", () => {
    it("asks for the top level and the home level once each, and not again behind them", async () => {
        await loadRoots();
        await settle();
        await settle();

        // The account's own root is not drawn; its level is the top of the tree.
        expect(topLevel.value.map((row) => row.id)).toEqual(["projects"]);
        expect(childrenOf("home").map((row) => row.id)).toEqual(["projects"]);
        expect(requests).toEqual(["roots", "children:home"]);
    });

    it("asks for a level once when it is opened", async () => {
        await loadRoots();
        requests.length = 0;

        toggleExpanded("projects");
        await settle();
        await settle();

        expect(childrenOf("projects").map((row) => row.id)).toEqual(["spec"]);
        expect(requests).toEqual(["children:projects"]);
    });
});

describe("a plugin's listing", () => {
    it("is one request", async () => {
        const page = await listChildrenPage("projects", { limit: 20 });
        await settle();

        expect(page.items.map((row) => row.id)).toEqual(["spec"]);
        expect(requests).toEqual(["children:projects"]);
    });

    it("is one request for two views asking the same question at the same moment", async () => {
        // A chat server opening: the rail and the conversation both list the same folder as they mount.
        let release!: () => void;
        pending.gate = new Promise((resolve) => (release = resolve));
        const first = listChildrenPage("projects", { limit: 500 });
        const second = listChildrenPage("projects", { limit: 500 });
        release();
        const [one, two] = await Promise.all([first, second]);

        expect(requests).toEqual(["children:projects"]);
        // Each its own array: a view that sorts what it was handed must not reorder the other's.
        expect(one.items).not.toBe(two.items);
        expect(one.items.map((row) => row.id)).toEqual(two.items.map((row) => row.id));
    });

    it("asks again for the same question once the first answer is in", async () => {
        await listChildrenPage("projects", { limit: 500 });
        await listChildrenPage("projects", { limit: 500 });

        // Nothing is kept: the second read is a new question, answered by whoever holds the data now.
        expect(requests).toEqual(["children:projects", "children:projects"]);
    });
});

describe("a batch", () => {
    it("is one request, and an id the answer leaves out is not the reader's", async () => {
        const found = await findContainers(["spec", "elsewhere"]);

        expect([...found.keys()]).toEqual(["spec"]);
        expect(requests).toEqual(["batch:spec,elsewhere"]);
    });
});

describe("the API client", () => {
    const sent: Record<string, string>[] = [];
    let answerHeaders: Record<string, string> = {};

    beforeEach(() => {
        sent.length = 0;
        answerHeaders = {};
        answeringOffline.value = false;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_input: string, init: { headers: Record<string, string> }) => {
                sent.push(init.headers);
                return new Response(JSON.stringify({ items: [], nextCursor: null, text: "" }), {
                    status: 200,
                    headers: { "content-type": "application/json", ...answerHeaders }
                });
            })
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("never asks copy-first for a container read", async () => {
        const client = new ApiClient();
        const id = "01a00000-0000-7000-8000-000000000001";
        await client.listRoots();
        await client.getContainer(id);
        await client.listChildren(id);
        await client.getContainers([id]);
        await client.readContent(id);
        await client.readContents([id]);

        expect(sent).toHaveLength(6);
        expect(sent.map((headers) => headers["x-note-copy-first"])).toEqual(Array(6).fill(undefined));
    });

    /**
     * The launch reads the desktop answers from its response cache (ADR 0174) are the exception: no
     * push keeps them current, so they are still asked early and again behind.
     */
    it("still asks copy-first for a launch read, and marks an early answer", async () => {
        const client = new ApiClient();
        const plain = await client.listViewGroups({ copyFirst: true });
        answerHeaders = { "x-note-from-copy": "1" };
        const early = await client.listViewGroups({ copyFirst: true });

        expect(sent[0]?.["x-note-copy-first"]).toBe("1");
        expect(answeredFromCopy(plain)).toBe(false);
        expect(answeredFromCopy(early)).toBe(true);
        // Early is not offline: the window must not conclude the server has gone.
        expect(answeringOffline.value).toBe(false);
    });

    it("takes a read the copy answered while offline as saying so", async () => {
        answerHeaders = { "x-note-offline": "1" };
        await new ApiClient().listRoots();
        expect(answeringOffline.value).toBe(true);
    });
});
