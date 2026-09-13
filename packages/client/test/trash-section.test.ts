// @vitest-environment jsdom
import type { TrashEntry, TrashPage } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";

/**
 * The trash panel reads more than its first page.
 *
 * It asked for a hundred entries and never read `nextCursor`, so the hundred-and-first thing
 * somebody deleted could not be restored from here — only swept away by "Empty trash".
 */

const server = vi.hoisted(() => ({ entries: [] as TrashEntry[], asked: [] as { after?: string; limit?: number }[] }));

vi.mock("@/state/auth", () => ({
    api: {
        trash: vi.fn(async (options: { after?: string; limit?: number } = {}): Promise<TrashPage> => {
            server.asked.push(options);
            const limit = options.limit ?? 50;
            const start = options.after
                ? server.entries.findIndex((entry) => entry.container.id === options.after) + 1
                : 0;
            const items = server.entries.slice(start, start + limit);
            const more = start + limit < server.entries.length;
            return { items, nextCursor: more ? items[items.length - 1]!.container.id : null, retentionDays: 7 };
        }),
        restoreContainer: vi.fn(async (id: string) => {
            const index = server.entries.findIndex((entry) => entry.container.id === id);
            const [entry] = server.entries.splice(index, 1);
            return entry!.container;
        }),
        purgeContainer: vi.fn(),
        emptyTrash: vi.fn()
    }
}));
vi.mock("@/state/confirm", () => ({ requestConfirmation: vi.fn(async () => true) }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/components/sidebar/icons", () => ({ containerIcon: () => "span" }));
vi.mock("vue-sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { default: TrashSection } = await import("@/components/settings/TrashSection.vue");

function entry(n: number): TrashEntry {
    const id = `t${String(n).padStart(4, "0")}`;
    return {
        container: { id, title: `Deleted ${n}`, parentId: "root", type: "document" },
        contained: 0,
        path: [],
        deletedAt: new Date(1_700_000_000_000 - n * 1000).toISOString(),
        purgeAt: new Date(1_700_600_000_000).toISOString()
    } as unknown as TrashEntry;
}

let app: App | undefined;

beforeEach(() => {
    server.entries = Array.from({ length: 250 }, (_, index) => entry(index + 1));
    server.asked = [];
});

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

async function settle(): Promise<void> {
    for (let turn = 0; turn < 6; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await nextTick();
    }
}

async function mount(): Promise<void> {
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(TrashSection));
    app.mount(host);
    await settle();
}

const rows = (): Element[] => [...document.querySelectorAll("[data-testid^=trash-entry-]")];
const more = (): HTMLButtonElement | null => document.querySelector("[data-testid=trash-load-more]");

describe("the trash panel", () => {
    it("reaches every entry, a page at a time", async () => {
        await mount();
        expect(rows()).toHaveLength(100);

        more()!.click();
        await settle();
        expect(rows()).toHaveLength(200);

        more()!.click();
        await settle();
        expect(rows()).toHaveLength(250);
        expect(more()).toBeNull();
        expect(document.querySelector("[data-testid=trash-entry-t0250]")).not.toBeNull();
    });

    it("keeps the pages it had after restoring one entry from past the first", async () => {
        await mount();
        more()!.click();
        await settle();
        expect(rows()).toHaveLength(200);

        document.querySelector<HTMLButtonElement>("[data-testid=trash-restore-t0150]")!.click();
        await settle();

        expect(document.querySelector("[data-testid=trash-entry-t0150]")).toBeNull();
        expect(rows().length).toBeGreaterThanOrEqual(199);
        expect(document.querySelector("[data-testid=trash-entry-t0200]")).not.toBeNull();
        expect(more()).not.toBeNull();
    });
});
