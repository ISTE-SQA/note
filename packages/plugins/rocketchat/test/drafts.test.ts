import { dropEmptyDraft, listDrafts } from "../src/lib/draft.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The unsent messages a room holds, and what becomes of an empty one.
 *
 * A room can hold several — two windows, a person and the agent, somebody with a second thing to say —
 * and the box steps between them. What this suite is really guarding is the listing: for a long time
 * it was one page of 200 children of a room whose children are its entire mirrored transcript, so a
 * busy room could not find its own draft, came up inert, and made one more every time the placeholder
 * was clicked. Nothing on screen said so, which is why it is asserted here rather than left to a view.
 */

const ROOM = "room-1";

interface Page {
    items: Container[];
    nextCursor: string | null;
}

function container(id: string, type: string, config: Record<string, unknown> | null = null): Container {
    return {
        id,
        type,
        pluginId: "dev.note.rocketchat",
        parentId: ROOM,
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "owner",
        config,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

/**
 * A platform that pages, because paging is the point: a fake that answered every listing in one page
 * would agree with the code that could not read past the first.
 */
function fakeCtx(children: Map<string, Container[]>, stored: Map<string, Container> = new Map()) {
    const removed: string[] = [];
    const listings: { id: string; limit: number }[] = [];
    const ctx = {
        containers: {
            get(id: string): Promise<Container> {
                return Promise.resolve(
                    stored.get(id) ?? container(id, "rocketchat-draft", { threadId: "", draft: true })
                );
            },
            children(id: string, options?: { after?: string; limit?: number }): Promise<Page> {
                const limit = options?.limit ?? 200;
                listings.push({ id, limit });
                const all = children.get(id) ?? [];
                const from = options?.after ? all.findIndex((child) => child.id === options.after) + 1 : 0;
                const items = all.slice(from, from + limit);
                const last = items.at(-1);
                return Promise.resolve({
                    items,
                    nextCursor: last && from + limit < all.length ? last.id : null
                });
            },
            remove(id: string): Promise<void> {
                removed.push(id);
                return Promise.resolve();
            }
        }
    } as unknown as ContainerContext;
    return { ctx, removed, listings };
}

describe("the drafts in a room", () => {
    it("answers with the room's own, in the order they were started", async () => {
        const { ctx } = fakeCtx(
            new Map([
                [
                    ROOM,
                    [
                        container("m1", "rocketchat-message"),
                        container("d1", "rocketchat-draft", { threadId: "", draft: true }),
                        container("m2", "rocketchat-message"),
                        container("d2", "rocketchat-draft", { threadId: "", draft: true })
                    ]
                ]
            ])
        );

        const found = await listDrafts(ctx, ROOM, "");

        expect(found.map((draft) => draft.id)).toEqual(["d1", "d2"]);
    });

    it("keeps a thread's drafts apart from the room's", async () => {
        const { ctx } = fakeCtx(
            new Map([
                [
                    ROOM,
                    [
                        container("d1", "rocketchat-draft", { threadId: "", draft: true }),
                        container("d2", "rocketchat-draft", { threadId: "abc", draft: true }),
                        container("d3", "rocketchat-draft", { threadId: "abc", draft: true })
                    ]
                ]
            ])
        );

        expect((await listDrafts(ctx, ROOM, "")).map((draft) => draft.id)).toEqual(["d1"]);
        expect((await listDrafts(ctx, ROOM, "abc")).map((draft) => draft.id)).toEqual(["d2", "d3"]);
    });

    it("counts a draft with no config as the room's, which is what the agent writes", async () => {
        // The agent's `create` takes a title and a body and nothing else — every other property is
        // dropped by the platform's field filter — so a draft it leaves has no `threadId` at all.
        const { ctx } = fakeCtx(new Map([[ROOM, [container("d1", "rocketchat-draft", null)]]]));

        expect((await listDrafts(ctx, ROOM, "")).map((draft) => draft.id)).toEqual(["d1"]);
    });

    it("finds one past the first page of a long transcript", async () => {
        const transcript = Array.from({ length: 600 }, (_, index) =>
            container(`m${String(index).padStart(4, "0")}`, "rocketchat-message")
        );
        const { ctx } = fakeCtx(
            new Map([[ROOM, [...transcript, container("d1", "rocketchat-draft", { threadId: "", draft: true })]]])
        );

        const found = await listDrafts(ctx, ROOM, "");

        expect(found.map((draft) => draft.id)).toEqual(["d1"]);
    });
});

describe("a draft nobody wrote in", () => {
    it("goes when the box is let go with nothing in it", async () => {
        const draft = container("d1", "rocketchat-draft", { threadId: "", draft: true });
        const { ctx, removed } = fakeCtx(new Map([["d1", []]]));

        expect(await dropEmptyDraft(ctx, draft, "   \n ")).toBe(true);
        expect(removed).toEqual(["d1"]);
    });

    it("stays when something was typed in it", async () => {
        const draft = container("d1", "rocketchat-draft", { threadId: "", draft: true });
        const { ctx, removed } = fakeCtx(new Map([["d1", []]]));

        expect(await dropEmptyDraft(ctx, draft, "half a sentence")).toBe(false);
        expect(removed).toEqual([]);
    });

    it("stays when it holds an app's form, or answers drafted for one (ADR 0231)", async () => {
        const draft = container("d1", "rocketchat-draft", { threadId: "", draft: true });
        const held = container("d1", "rocketchat-draft", { threadId: "", draft: true, form: { view: {} } });
        const { ctx, removed } = fakeCtx(new Map([["d1", []]]), new Map([["d1", held]]));

        // The copy the box holds is from before the form was written; the decision reads it fresh.
        expect(await dropEmptyDraft(ctx, draft, "")).toBe(false);
        expect(removed).toEqual([]);
    });

    it("stays when it holds a container, whatever its text says", async () => {
        const draft = container("d1", "rocketchat-draft", { threadId: "", draft: true });
        const { ctx, removed } = fakeCtx(new Map([["d1", [container("f1", "file")]]]));

        expect(await dropEmptyDraft(ctx, draft, "")).toBe(false);
        expect(removed).toEqual([]);
    });
});
