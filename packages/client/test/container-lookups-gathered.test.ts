import { containerAvailable, findContainer } from "@/state/containers/lookup";
import { resetContainers } from "@/state/containers/sync";
import type { Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Lookups of one container each, asked in the same moment, are one batch (2026-10-23): a screen of
 * embeds used to be a request per embed, and the phone's WebView queued 25 of them for a second.
 */
const getContainers = vi.fn(async (_ids: readonly string[]) => new Map<string, Container>());
const getContainer = vi.fn(async (_id: string) => undefined as unknown as Container);

vi.mock("@/state/auth", () => ({
    api: {
        getContainers: (ids: readonly string[]) => getContainers(ids),
        getContainer: (id: string) => getContainer(id)
    },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return { connection: { on: () => () => {}, state: ref("open"), scope: ref(undefined), send: () => {} } };
});
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function container(id: string, extra: Partial<Container> = {}): Container {
    return {
        id,
        type: "calendar-event",
        pluginId: "dev.note.calendar",
        parentId: "root",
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

beforeEach(() => {
    resetContainers();
    getContainers.mockReset();
    getContainer.mockReset();
});

afterEach(() => resetContainers());

describe("looking up containers one at a time", () => {
    it("asks once for every id asked about together, and once per id", async () => {
        getContainers.mockImplementation(async (ids) => new Map(ids.map((id) => [id, container(id)])));
        const answers = await Promise.all([
            findContainer("a"),
            findContainer("b"),
            containerAvailable("c"),
            findContainer("a")
        ]);
        expect(getContainers).toHaveBeenCalledTimes(1);
        expect([...getContainers.mock.calls[0]![0]].sort()).toEqual(["a", "b", "c"]);
        expect(answers.map((answer) => (typeof answer === "object" ? answer?.id : answer))).toEqual([
            "a",
            "b",
            true,
            "a"
        ]);
    });

    it("leaves out what the batch left out, and falls back one by one when it fails", async () => {
        getContainers.mockResolvedValueOnce(new Map([["a", container("a")]]));
        await expect(Promise.all([findContainer("a"), findContainer("gone")])).resolves.toEqual([
            expect.objectContaining({ id: "a" }),
            undefined
        ]);

        getContainers.mockRejectedValueOnce(new Error("network"));
        getContainer.mockImplementation(async (id) => container(id));
        await expect(Promise.all([findContainer("x"), findContainer("y")])).resolves.toEqual([
            expect.objectContaining({ id: "x" }),
            expect.objectContaining({ id: "y" })
        ]);
        expect(getContainer).toHaveBeenCalledTimes(2);
    });
});
