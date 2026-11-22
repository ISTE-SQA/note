import { ApiRequestError } from "@/lib/api";
import { containerAvailable, findContainers } from "@/state/containers/lookup";
import { resetContainers } from "@/state/containers/sync";
import type { Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whether an embed has anything to draw, which hosts act on.
 *
 * "unavailable" makes an invitation fall back to its `.ics` and a calendar card close itself, so it may
 * only be said of a container that is really not there for this reader. A read that failed — the
 * network, a 500 — is not that answer, and must reach the caller as a failure.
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

describe("an embed's availability", () => {
    it("is yes for a container the batch carries", async () => {
        getContainers.mockResolvedValue(new Map([["event", container("event")]]));
        await expect(containerAvailable("event")).resolves.toBe(true);
    });

    it("is no for one the batch leaves out, which is how the platform says not yours", async () => {
        getContainers.mockResolvedValue(new Map());
        await expect(containerAvailable("gone")).resolves.toBe(false);
    });

    it("is no for a container in the trash", async () => {
        getContainers.mockResolvedValue(
            new Map([["event", container("event", { deletedAt: "2026-09-15T00:00:00Z" })]])
        );
        await expect(containerAvailable("event")).resolves.toBe(false);
    });

    it("is no for a refusal when only the single route can answer", async () => {
        getContainers.mockRejectedValue(new Error("unanswerable"));
        getContainer.mockRejectedValue(new ApiRequestError("not_found", "Not found", 404));
        await expect(containerAvailable("event")).resolves.toBe(false);
    });

    it("is no answer at all when the read fails", async () => {
        getContainers.mockRejectedValue(new ApiRequestError("network", "Failed to fetch", 0));
        getContainer.mockRejectedValue(new ApiRequestError("network", "Failed to fetch", 0));
        await expect(containerAvailable("event")).rejects.toThrow(/fetch/);
    });
});

describe("the batch a plugin reads absence from", () => {
    it("does not turn a failed request into a set of absences", async () => {
        getContainers.mockRejectedValue(new ApiRequestError("network", "Failed to fetch", 0));
        await expect(findContainers(["event"])).rejects.toThrow(/fetch/);
    });
});
