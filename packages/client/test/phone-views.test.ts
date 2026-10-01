import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, ref, watch } from "vue";

/**
 * A plugin's container-less view on the phone: a screen until it has a container, then a tab.
 *
 * "the agent should only become a tab when sending something" (2026-10-01). The plugin asks the same
 * API on both shells, so these say what the phone answers it with — and that the desktop's answer to
 * the one new option, `open` with a container, is the open-then-set it replaces.
 */

const compact = ref(true);
const agentTab = ref<{ paneId: string; tabId: string; containerId: string | null; visible: boolean }>();

const layout = vi.hoisted(() => ({
    activateTab: vi.fn(),
    ensureViewGroupsLoaded: vi.fn(async () => {}),
    openBlankTab: vi.fn(async () => "tab-new"),
    openBlankTabAside: vi.fn(async () => "tab-aside"),
    openInLayout: vi.fn(),
    setTabContainer: vi.fn(),
    focusPane: vi.fn()
}));

vi.mock("@/state/compact", () => ({ compact }));
vi.mock("@/state/shell", () => ({ paneAreaWidth: ref(0) }));
vi.mock("@/state/layout", () => ({
    ...layout,
    activeGroup: ref({ id: "group" }),
    activeLayout: ref(undefined),
    tabOfKind: () => computed(() => agentTab.value)
}));

const { createViewApi } = await import("@/state/plugin-views");
const { mobileScreen, screenView, showScreen } = await import("@/state/mobile");

const KIND = "dev.note.chat:chat";

beforeEach(() => {
    vi.clearAllMocks();
    compact.value = true;
    agentTab.value = undefined;
    showScreen("page");
    screenView.value = undefined;
});

describe("the agent's draft on the phone", () => {
    it("is a screen, and the plugin is told it is on screen with nothing in it", async () => {
        const views = createViewApi("dev.note.chat");
        const tab = views.tab("chat");
        await views.open("chat", { placement: "column" });

        expect(mobileScreen.value).toBe("view");
        expect(screenView.value).toBe(KIND);
        expect(tab.value).toEqual({ tabId: `screen:${KIND}`, containerId: null, visible: true });
        expect(layout.openBlankTab).not.toHaveBeenCalled();
        expect(layout.openBlankTabAside).not.toHaveBeenCalled();
    });

    it("becomes a tab when its first message makes the conversation, and the page comes forward", async () => {
        const views = createViewApi("dev.note.chat");
        await views.open("chat");
        views.setContainer("chat", "chat-1");

        expect(layout.openInLayout).toHaveBeenCalledWith("chat-1");
        expect(layout.setTabContainer).not.toHaveBeenCalled();
        expect(mobileScreen.value).toBe("page");
        expect(views.tab("chat").value).toBeUndefined();
    });

    it("leaves the conversation in front alone for a new chat, and puts the screen up instead", () => {
        agentTab.value = { paneId: "pane", tabId: "tab-chat", containerId: "chat-old", visible: true };
        const views = createViewApi("dev.note.chat");
        views.setContainer("chat", null);

        expect(layout.setTabContainer).not.toHaveBeenCalled();
        expect(mobileScreen.value).toBe("view");
        expect(views.tab("chat").value?.containerId).toBeNull();
    });

    it("opens a conversation asked for by name as a tab, without the draft screen in between", async () => {
        const views = createViewApi("dev.note.chat");
        const screens: string[] = [];
        const stop = watch(mobileScreen, (value) => screens.push(value), { flush: "sync" });
        await views.open("chat", { placement: "column", containerId: "chat-2" });
        stop();

        expect(layout.openInLayout).toHaveBeenCalledWith("chat-2");
        expect(screens).not.toContain("view");
    });
});

describe("the desktop", () => {
    it("opens the view's tab holding a container in one call", async () => {
        compact.value = false;
        const views = createViewApi("dev.note.chat");
        agentTab.value = undefined;
        layout.openBlankTab.mockImplementationOnce(async () => {
            agentTab.value = { paneId: "pane", tabId: "tab-new", containerId: null, visible: true };
            return "tab-new";
        });
        await views.open("chat", { containerId: "chat-3" });

        expect(layout.setTabContainer).toHaveBeenCalledWith("tab-new", "chat-3");
        expect(mobileScreen.value).toBe("page");
    });

    it("brings an open tab forward and puts the container in it, asking for no column", async () => {
        compact.value = false;
        agentTab.value = { paneId: "pane", tabId: "tab-chat", containerId: "chat-old", visible: false };
        const views = createViewApi("dev.note.chat");
        await views.open("chat", { placement: "column", containerId: "chat-4" });

        expect(layout.activateTab).toHaveBeenCalledWith("pane", "tab-chat");
        expect(layout.openBlankTabAside).not.toHaveBeenCalled();
        expect(layout.setTabContainer).toHaveBeenCalledWith("tab-chat", "chat-4");
    });
});
