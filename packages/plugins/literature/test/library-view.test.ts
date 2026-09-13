// @vitest-environment jsdom
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { shelfFor } from "../src/lib/shelves";
import LibraryView from "../src/views/LibraryView.vue";

/**
 * A shelf of a few hundred sources, drawn.
 *
 * The rows are free — the whole record is in `config` — so the view lists every source, and the only
 * question is how many of them it puts in the DOM. It used to be all of them, with the search bar
 * pinned `sticky` inside the scroller so the scrollbar ran through it.
 */

const TOTAL = 350;

function source(n: number): Container {
    const id = `s${String(n).padStart(4, "0")}`;
    return {
        id,
        type: "literature",
        pluginId: "dev.note.literature",
        parentId: "library",
        sortKey: id,
        title: `Paper ${n}`,
        icon: null,
        color: null,
        ownerId: "owner",
        config: { entryType: "article", citationKey: id, fields: { title: `Paper ${n}`, author: `Writer ${id}` } },
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(1_700_000_000_000).toISOString(),
        updatedAt: new Date(1_700_000_000_000).toISOString(),
        deletedAt: null
    } as Container;
}

let app: App | undefined;

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    // Wide enough to split, so `show` selects rather than refusing.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 1400,
        height: 900,
        top: 0,
        left: 0,
        right: 1400,
        bottom: 900,
        x: 0,
        y: 0,
        toJSON: () => ({})
    } as DOMRect);
    HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

function context(): ContainerContext {
    const items = Array.from({ length: TOTAL }, (_, index) => source(index + 1));
    return {
        containerId: "library",
        mode: "full",
        permission: ref("edit"),
        view: { ref: <T>(_key: string, initial: T) => ref(initial) },
        containers: {
            children: vi.fn(async () => ({ items, nextCursor: null })),
            onChanged: () => () => {}
        },
        ui: { open: vi.fn(), toast: vi.fn(), embed: vi.fn(async () => () => {}) },
        onDispose: () => {}
    } as unknown as ContainerContext;
}

async function settle(): Promise<void> {
    for (let turn = 0; turn < 6; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await nextTick();
    }
}

async function mount(): Promise<ContainerContext> {
    const ctx = context();
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(LibraryView, { ctx }));
    app.mount(host);
    await settle();
    return ctx;
}

const drawnRows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>("[data-source]")];
const viewport = (): HTMLElement => document.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;

describe("the library's list", () => {
    it("draws a window of the shelf, not all of it, while counting all of it", async () => {
        await mount();
        expect(drawnRows()).toHaveLength(100);
        expect(document.querySelector("[data-slot=library-bar]")?.textContent).toContain(String(TOTAL));
    });

    it("draws the next step as the reader nears the end, up to the whole shelf", async () => {
        await mount();
        viewport().dispatchEvent(new Event("scroll"));
        await nextTick();
        expect(drawnRows()).toHaveLength(200);
        for (let step = 0; step < 5; step += 1) {
            viewport().dispatchEvent(new Event("scroll"));
            await nextTick();
        }
        expect(drawnRows()).toHaveLength(TOTAL);
    });

    it("starts a different order at its top again", async () => {
        await mount();
        viewport().dispatchEvent(new Event("scroll"));
        await nextTick();
        expect(drawnRows()).toHaveLength(200);
        const byYear = [...document.querySelectorAll<HTMLButtonElement>("[aria-pressed]")].find(
            (button) => button.textContent?.trim() === "Year"
        );
        byYear!.click();
        await nextTick();
        await nextTick();
        expect(drawnRows()).toHaveLength(100);
    });

    it("draws far enough to show a source revealed from past the window", async () => {
        const ctx = await mount();
        const onScreen = new Set(drawnRows().map((row) => row.dataset.source));
        const hidden = Array.from({ length: TOTAL }, (_, index) => source(index + 1).id).find(
            (id) => !onScreen.has(id)
        )!;
        expect(shelfFor(ctx)!.show(hidden)).toBe(true);
        await settle();
        const row = document.querySelector<HTMLElement>(`[data-source="${hidden}"]`);
        expect(row).not.toBeNull();
        expect(row!.scrollIntoView).toHaveBeenCalled();
    });

    it("keeps the search bar out of the scroller, so the scrollbar runs beside the rows only", async () => {
        await mount();
        const search = document.querySelector("input[aria-label='Search this library']")!;
        expect(search).not.toBeNull();
        expect(viewport().contains(search)).toBe(false);
        expect(viewport().contains(drawnRows()[0]!)).toBe(true);
    });
});
