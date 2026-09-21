import type { Container } from "@note/protocol";
import type * as Navigate from "@/components/search/navigate";
import type * as ContainerInstances from "@/state/container-instances";
import type { ContainerContext } from "@note/plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What an open lands on when an ancestor captures it (ADR 0087), and the two things that are not
 * captured (ADR 0157): a file, and a container the open came from inside of.
 *
 * The layout is mocked, so "what opened" is the first argument of `openInLayout` — the one tab the
 * reader ends up looking at.
 */

const byId = new Map<string, Container>();
const ancestry = new Map<string, Container[]>();
const openInLayout = vi.fn();
const navigateTab = vi.fn();

vi.mock("@/state/containers", () => ({
    findContainer: (id: string) => Promise.resolve(byId.get(id)),
    loadAncestors: (id: string) => Promise.resolve(ancestry.get(id) ?? []),
    select: () => {}
}));
vi.mock("@/state/container-types", () => ({
    anythingCapturesOpen: { value: true },
    capturesOpen: (type: string | undefined) => type === "chat-server" || type === "document"
}));
vi.mock("@/state/layout", () => ({
    ensureViewGroupsLoaded: () => Promise.resolve(),
    openInLayout: (...args: unknown[]) => openInLayout(...args),
    navigateTab: (...args: unknown[]) => navigateTab(...args)
}));
vi.mock("@/router", () => ({ router: { currentRoute: { value: { name: "shell" } }, push: () => {} } }));
vi.mock("@/state/recents", () => ({ rememberOpened: () => {}, forgetOpened: () => {} }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {} } }));
vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, error: () => {}, info: () => {} } }));

/**
 * Fresh per test: a capture queues its reveal for the application's first mount, and that queue is
 * module state — a later test mounting the same page would be handed an earlier test's reveal.
 */
let openContainer: typeof Navigate.openContainer;
let registerContainerInstance: typeof ContainerInstances.registerContainerInstance;

function container(id: string, type: string, parentId: string | null): Container {
    const row = { id, type, title: id, parentId, linkTo: null } as unknown as Container;
    byId.set(id, row);
    return row;
}

/** A tree: `path` root first, each the parent of the next. */
function tree(...path: [id: string, type: string][]): void {
    const rows: Container[] = [];
    for (const [id, type] of path) {
        const row = container(id, type, rows.at(-1)?.id ?? null);
        ancestry.set(id, [...rows]);
        rows.push(row);
    }
}

const releases: (() => void)[] = [];

function mount(viewKey: string, containerId: string): void {
    releases.push(
        registerContainerInstance({
            viewKey,
            containerId,
            type: byId.get(containerId)?.type ?? "document",
            ctx: { containerId } as unknown as ContainerContext,
            impl: { type: "document" }
        })
    );
}

function opened(): string[] {
    return openInLayout.mock.calls.map((call) => call[0] as string);
}

beforeEach(async () => {
    vi.resetModules();
    ({ openContainer } = await import("@/components/search/navigate"));
    ({ registerContainerInstance } = await import("@/state/container-instances"));
    tree(["server", "chat-server"], ["room", "chat-room"], ["message", "chat-message"], ["attachment", "file"]);
    tree(["pageA", "document"], ["table", "table"], ["pasted", "file"]);
    tree(["pageB", "document"]);
    tree(["outer", "directory"], ["mid", "document"], ["inner", "table"]);
});

afterEach(() => {
    releases.splice(0).forEach((release) => release());
    byId.clear();
    ancestry.clear();
    openInLayout.mockReset();
    navigateTab.mockReset();
});

describe("capture", () => {
    it("opens the application a message lives in", async () => {
        await openContainer("message");
        expect(opened()).toEqual(["server"]);
    });

    it("still opens a table embedded in another page in its own page", async () => {
        mount("tab:b", "pageB");
        await openContainer("table", { from: "tab:b/table" });
        expect(opened()).toEqual(["pageA"]);
    });
});

describe("a file is opened as itself", () => {
    it("under a chat message", async () => {
        await openContainer("attachment");
        expect(opened()).toEqual(["attachment"]);
    });

    it("pasted into a page and embedded elsewhere", async () => {
        mount("tab:b", "pageB");
        await openContainer("pasted", { from: "tab:b/pasted" });
        expect(opened()).toEqual(["pasted"]);
    });
});

describe("the view the open came from is not captured into", () => {
    it("a captioned embed inside the page that holds its target", async () => {
        mount("tab:a", "pageA");
        await openContainer("table", { from: "tab:a/table" });
        expect(opened()).toEqual(["table"]);
    });

    it("but a quote of a message deeper in the application still opens there", async () => {
        // The chat client is on screen, and the message is in some room of it: capture switches room,
        // which is a different place, not the card that was clicked.
        mount("tab:s", "server");
        await openContainer("message", { from: "tab:s/message" });
        expect(opened()).toEqual(["server"]);
    });

    it("an embed inside an embed of the capturing page", async () => {
        mount("tab:b", "pageB");
        mount("tab:b/mid", "mid");
        await openContainer("inner", { from: "tab:b/mid/inner" });
        expect(opened()).toEqual(["inner"]);
    });
});

describe("a followed link", () => {
    it("takes the place of what the tab was showing", async () => {
        await openContainer("pageB", { navigate: "t1" });
        expect(navigateTab.mock.calls).toEqual([["t1", "pageB"]]);
        expect(opened()).toEqual([]);
    });

    it("lands on the application when that is what captures it", async () => {
        await openContainer("message", { navigate: "t1" });
        expect(navigateTab.mock.calls).toEqual([["t1", "server"]]);
    });
});
