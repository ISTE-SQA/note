// @vitest-environment jsdom
import type { PluginRuntime } from "@note/protocol";
import { computed, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "What changed since this browser last looked" (`what-changed.ts`), for plugins: arriving or leaving,
 * as the **registry** says — never as this window happened to load them. A plugin whose code could not
 * be had after the app woke up was announced as removed, and as added again when it next loaded.
 */

const installed = ref<PluginRuntime[]>([]);
const status = ref<"idle" | "loading" | "ready" | "error">("ready");
const said: string[] = [];

vi.mock("@/state/plugins", () => ({
    installedPlugins: computed(() => installed.value),
    pluginRegistryStatus: computed(() => status.value)
}));
vi.mock("@/state/auth", () => ({ currentUser: ref({ id: "u1" }) }));
vi.mock("@/lib/desktop-update", () => ({ desktopBridge: () => undefined }));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {} } }));
vi.mock("vue-sonner", () => ({
    toast: { success: (message: string) => said.push(message), info: (message: string) => said.push(message) }
}));
vi.stubGlobal("__NOTE_VERSION__", "1.0.0");

const { noticeWhatChanged } = await import("@/state/what-changed");

function plugin(id: string): PluginRuntime {
    return { id, name: id, version: "v1" } as unknown as PluginRuntime;
}

async function look(): Promise<void> {
    noticeWhatChanged();
    await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
    localStorage.clear();
    said.length = 0;
    status.value = "ready";
});

describe("the plugins said to have changed", () => {
    it("are the ones the registry added or took away", async () => {
        installed.value = [plugin("chat"), plugin("mail")];
        await look();
        installed.value = [plugin("chat"), plugin("calendar")];
        await look();
        expect(said).toEqual(["calendar was added", "mail was removed"]);
    });

    it("says nothing when the registry could not be read, and does not forget what it saw", async () => {
        installed.value = [plugin("chat")];
        await look();
        status.value = "error";
        installed.value = [];
        await look();
        status.value = "ready";
        installed.value = [plugin("chat")];
        await look();
        expect(said).toEqual([]);
    });
});
