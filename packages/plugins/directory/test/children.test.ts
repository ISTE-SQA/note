import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { loadChildPage, loadChildren, pageSize } from "../src/lib/children";

/**
 * The two ways this plugin reads a directory, and why there are two.
 *
 * `toText` must have all of it — a projection that stopped at the first page would be a listing that
 * quietly lies about what a folder contains — while the *view* must not wait for all of it before it
 * can draw anything. Both are one call away from each other, so what keeps them honest is that the
 * difference is deliberate rather than accidental.
 */

function child(id: string): Container {
    return {
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: "dir",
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
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

/** A context whose `children` hands out fixed pages and records how it was asked. */
function context(pages: Container[][]): {
    ctx: ContainerContext;
    asked: { after?: string; limit?: number }[];
} {
    const asked: { after?: string; limit?: number }[] = [];
    const ctx = {
        containerId: "dir",
        containers: {
            children: async (_id: string, options: { after?: string; limit?: number } = {}) => {
                asked.push(options);
                const index = options.after ? Number(options.after) : 0;
                return {
                    items: pages[index] ?? [],
                    nextCursor: index + 1 < pages.length ? String(index + 1) : null
                };
            }
        }
    } as unknown as ContainerContext;
    return { ctx, asked };
}

describe("loadChildren", () => {
    it("follows the cursor to the end, because `toText` may not stop early", async () => {
        const { ctx, asked } = context([[child("a"), child("b")], [child("c")]]);

        expect((await loadChildren(ctx)).map((item) => item.id)).toEqual(["a", "b", "c"]);
        expect(asked).toHaveLength(2);
        expect(asked[0]).toMatchObject({ limit: pageSize });
        expect(asked[1]).toMatchObject({ after: "1" });
    });

    it("asks once for a directory that fits in a page", async () => {
        const { ctx, asked } = context([[child("only")]]);
        expect(await loadChildren(ctx)).toHaveLength(1);
        expect(asked).toHaveLength(1);
    });
});

describe("loadChildPage", () => {
    it("takes one page and says where the next one starts", async () => {
        const { ctx, asked } = context([[child("a")], [child("b")]]);

        const first = await loadChildPage(ctx);
        expect(first.items.map((item) => item.id)).toEqual(["a"]);
        expect(first.next).toBe("1");
        expect(asked).toHaveLength(1);

        const second = await loadChildPage(ctx, { after: first.next });
        expect(second.items.map((item) => item.id)).toEqual(["b"]);
        // No cursor is what "that was the last of it" looks like to the view.
        expect(second.next).toBeUndefined();
    });

    it("sends no cursor for the first page, rather than an empty one", async () => {
        const { ctx, asked } = context([[child("a")]]);
        await loadChildPage(ctx);
        expect(asked[0]).not.toHaveProperty("after");
    });

    it("hands the search to the server rather than filtering the page it got back", async () => {
        const { ctx, asked } = context([[child("a")]]);
        await loadChildPage(ctx, { query: "kestrel" });
        // The whole point: one page of a level is not the level, so a filter applied here would
        // search however far the listing had been paged and quietly call that the answer.
        expect(asked[0]).toMatchObject({ query: "kestrel" });
    });

    it("leaves an empty search off the request entirely", async () => {
        const { ctx, asked } = context([[child("a")]]);
        await loadChildPage(ctx, { query: "" });
        expect(asked[0]).not.toHaveProperty("query");
    });
});
