import {
    isLocalGroupId,
    newLocalGroupId,
    readLayoutDrafts,
    readLocalGroups,
    writeLayoutDrafts,
    writeLocalGroups
} from "@/lib/local-view-groups";
import { emptyLayout, type ViewGroup } from "@note/protocol";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * The unpinned view groups, which live in this browser and are read back from a string a user can
 * edit (Note.md §6.1).
 *
 * The round trip is the least of it — the interesting half is what happens to storage that has been
 * tampered with, downgraded or written by a version that thought a layout looked different. The rule
 * this file exists to hold is that *nothing* out of storage can stop the shell from starting.
 */

/** The tests run in the `node` environment, so `window.localStorage` has to be brought along. */
const store = new Map<string, string>();
Object.defineProperty(globalThis, "window", {
    value: {
        localStorage: {
            getItem: (key: string) => store.get(key) ?? null,
            setItem: (key: string, value: string) => void store.set(key, value),
            removeItem: (key: string) => void store.delete(key)
        }
    },
    configurable: true,
    writable: true
});

function group(overrides: Partial<ViewGroup> = {}): ViewGroup {
    const now = new Date().toISOString();
    return {
        id: newLocalGroupId(),
        name: "Workspace",
        icon: null,
        color: null,
        pinned: false,
        open: true,
        sortKey: "a0",
        folder: null,
        layout: emptyLayout("pane-1"),
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now,
        ...overrides
    };
}

function poison(userId: string, value: unknown): void {
    store.set(`note.view-groups.${userId}`, JSON.stringify(value));
}

describe("local view groups", () => {
    beforeEach(() => store.clear());

    it("round-trips what was written", () => {
        const one = group({ name: "Reading" });
        const two = group({ name: "Writing", sortKey: "a1" });
        writeLocalGroups("user-1", [one, two]);

        expect(readLocalGroups("user-1")).toEqual([one, two]);
    });

    it("keeps one user's groups out of another's", () => {
        writeLocalGroups("user-1", [group({ name: "Mine" })]);

        expect(readLocalGroups("user-2")).toEqual([]);
    });

    it("forgets everything when the last group goes, rather than storing an empty list", () => {
        writeLocalGroups("user-1", [group()]);
        writeLocalGroups("user-1", []);

        expect(store.size).toBe(0);
    });

    it("survives storage that is not what it expects", () => {
        store.set("note.view-groups.user-1", "{ not json");
        expect(readLocalGroups("user-1")).toEqual([]);

        poison("user-1", { id: "local-1" });
        expect(readLocalGroups("user-1")).toEqual([]);

        poison("user-1", [null, 7, "a group"]);
        expect(readLocalGroups("user-1")).toEqual([]);
    });

    it("drops a group whose layout is not a tree", () => {
        const cycle = {
            nodes: [
                { id: "a", parentId: "b", direction: null, size: 1, tabs: [], activeTabId: null },
                { id: "b", parentId: "a", direction: null, size: 1, tabs: [], activeTabId: null }
            ],
            activeNodeId: "a"
        };
        poison("user-1", [{ ...group(), layout: cycle }, group()]);

        // The good one is still there: one unreadable row is not a reason to lose the others.
        expect(readLocalGroups("user-1")).toHaveLength(1);
    });

    it("refuses a row that claims an id the server would have issued", () => {
        poison("user-1", [{ ...group(), id: "0192f0e0-0000-7000-8000-000000000000" }]);

        expect(readLocalGroups("user-1")).toEqual([]);
    });

    it("refuses a row that claims to be a saved layout", () => {
        // Pinned means "the server has it". A local row saying so would be listed in the rail as a
        // saved layout that no other machine has ever heard of.
        poison("user-1", [{ ...group(), pinned: true }]);

        expect(readLocalGroups("user-1")[0].pinned).toBe(false);
    });

    it("tells the two kinds of id apart", () => {
        expect(isLocalGroupId(newLocalGroupId())).toBe(true);
        expect(isLocalGroupId("0192f0e0-0000-7000-8000-000000000000")).toBe(false);
    });
});

/**
 * The working arrangements of the *saved* workspaces (ADR 0019). Same storage, same hostility: this
 * is JSON a user can edit, and a layout that is not a tree would send the pure tree functions round a
 * cycle before anything noticed.
 */
describe("layout drafts", () => {
    const owner = "user-drafts";

    beforeEach(() => store.clear());

    it("round-trips what this browser is working in", () => {
        const layout = emptyLayout("pane-1");
        writeLayoutDrafts(owner, new Map([["019f-abc", layout]]));
        expect([...readLayoutDrafts(owner)]).toEqual([["019f-abc", layout]]);
    });

    it("forgets the key rather than storing nothing", () => {
        writeLayoutDrafts(owner, new Map([["019f-abc", emptyLayout("pane-1")]]));
        writeLayoutDrafts(owner, new Map());
        expect(store.has(`note.workspace-drafts.${owner}`)).toBe(false);
    });

    it("drops a draft that is not a tree and keeps the ones that are", () => {
        const good = emptyLayout("pane-1");
        store.set(
            `note.workspace-drafts.${owner}`,
            JSON.stringify({ good, cycle: { nodes: [{ id: "a", parentId: "a", tabs: [] }] }, rubbish: 7 })
        );
        expect([...readLayoutDrafts(owner).keys()]).toEqual(["good"]);
    });

    it("survives storage holding something that is not an object at all", () => {
        store.set(`note.workspace-drafts.${owner}`, "[1,2,3]");
        expect(readLayoutDrafts(owner).size).toBe(0);
        store.set(`note.workspace-drafts.${owner}`, "not json");
        expect(readLayoutDrafts(owner).size).toBe(0);
    });
});
