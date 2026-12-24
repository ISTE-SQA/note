// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { emptyLayout, type Container, type User, type ViewGroup } from "@note/protocol";
import { openTab } from "@/lib/layout-tree";
import { adoptPasskeySession } from "@/state/auth";
import { containersById } from "@/state/containers";
import { rootIds } from "@/state/containers/cache";
import { activeGroupId, groupsById } from "@/state/layout/store";
import { place, windowTitle } from "@/state/place";

/** What macOS' title row and window title say (ADR 0002). */

function hold(id: string, title: string, parentId: string | null): void {
    containersById.set(id, { id, title, parentId } as Container);
}

function show(name: string, containerId?: string): void {
    const layout = containerId ? openTab(emptyLayout(), containerId).layout : emptyLayout();
    groupsById.set("work", { id: "work", name, layout } as ViewGroup);
    activeGroupId.value = "work";
}

beforeEach(() => {
    containersById.clear();
    groupsById.clear();
    activeGroupId.value = undefined;
});

describe("where the focused tab is", () => {
    it("is the workspace, the folders from the root down, and the container", () => {
        hold("projects", "Projects", null);
        hold("thesis", "Thesis", "projects");
        hold("chapter", "Chapter 2", "thesis");
        show("Work", "chapter");

        expect(place.value).toEqual({
            workspace: "Work",
            folders: [
                { id: "projects", title: "Projects" },
                { id: "thesis", title: "Thesis" }
            ],
            title: "Chapter 2"
        });
        expect(windowTitle(place.value)).toBe("Chapter 2 — Work");
    });

    it("starts at the first folder that can be read, for something shared out of another tree", () => {
        hold("chapter", "Chapter 2", "not-ours");
        show("Work", "chapter");
        expect(place.value.folders).toEqual([]);
    });

    it("leaves out this account's own root, which the sidebar does not show either", () => {
        adoptPasskeySession({ accessToken: "t", expiresIn: 900, user: { id: "me" } as User });
        containersById.set("home", { id: "home", title: "Home", parentId: null, ownerId: "me" } as Container);
        rootIds.value = ["home"];
        hold("thesis", "Thesis", "home");
        hold("chapter", "Chapter 2", "thesis");
        show("Work", "chapter");
        expect(place.value.folders.map((folder) => folder.id)).toEqual(["thesis"]);
    });

    it("ends, for parents that go round in a circle", () => {
        hold("a", "A", "b");
        hold("b", "B", "a");
        show("Work", "a");
        expect(place.value.folders.map((folder) => folder.id)).toEqual(["b"]);
    });

    it("is the workspace alone with nothing open, and nothing at all without one", () => {
        show("Work");
        expect(windowTitle(place.value)).toBe("Work");
        activeGroupId.value = undefined;
        expect(windowTitle(place.value)).toBe("Note");
    });
});
