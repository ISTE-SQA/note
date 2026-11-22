import { toggleExpanded } from "@/state/containers";
import { expanded } from "@/state/containers/cache";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The tree's expansion state, which is a set of ids and therefore exactly as good as the ids put in
 * it. A link (§2.3) is where that bites: it is a second row for a container that lives somewhere
 * else, and the two rows are not the same row.
 */

const listChildren = vi.fn(async (_parentId: string) => ({ items: [], nextCursor: null }));

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: (id: string) => listChildren(id)
    },
    currentUser: { value: undefined }
}));

// The store reaches the shell through these two, and both reach the DOM on import. The tests run in
// the `node` environment (see `vitest.config.ts`), so they are stood in for rather than loaded.
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {}, state: { value: "open" } } }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

afterEach(() => {
    expanded.clear();
    listChildren.mockClear();
});

describe("toggleExpanded", () => {
    it("opens and shuts the row it was given", () => {
        toggleExpanded("row");
        expect(expanded.has("row")).toBe(true);
        toggleExpanded("row");
        expect(expanded.has("row")).toBe(false);
    });

    it("opens a link's row without opening the row of what it points at", () => {
        toggleExpanded("link", "target");

        expect(expanded.has("link")).toBe(true);
        // The bug this replaces: expanding a link to a directory expanded the directory itself, in
        // whatever other part of the tree the user could see it.
        expect(expanded.has("target")).toBe(false);
    });

    it("loads the children of what the row is showing, not of the row", () => {
        // Ids of their own: what has been loaded once is remembered for the life of the module, so a
        // second test reusing a name would be asserting on the first test's request.
        toggleExpanded("second-link", "second-target");

        expect(listChildren).toHaveBeenCalledWith("second-target");
        expect(listChildren).not.toHaveBeenCalledWith("second-link");
    });
});
