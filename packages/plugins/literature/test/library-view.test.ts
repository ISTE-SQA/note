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
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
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

const fromBibtex = vi.fn(async () => ({ ids: ["n1", "n2"], skipped: 1 }));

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
        capabilities: { get: vi.fn(async () => ({ name: "literature.fromBibtex", invoke: fromBibtex })) },
        ui: { open: vi.fn(), toast: vi.fn(), embed: vi.fn(async () => () => {}) },
        log: { warn: vi.fn(), debug: vi.fn() },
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

    it("imports a .bib dropped on the list, without the box being opened, and keeps it from the shell", async () => {
        const ctx = await mount();
        const bib = "@article{a, title = {A}}\n@article{b, title = {B}}\n@article{c, title = {C}}";
        const file = { name: "refs.bib", type: "", text: async () => bib } as unknown as File;
        const drop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [file] } });
        const outside = vi.fn();
        document.body.addEventListener("drop", outside);

        document.querySelector("[data-slot=library-column]")!.dispatchEvent(drop);
        await settle();

        expect(drop.defaultPrevented).toBe(true);
        expect(outside).not.toHaveBeenCalled();
        expect(fromBibtex).toHaveBeenCalledWith(
            expect.objectContaining({ bibtex: bib, parentId: "library", skipDuplicates: true })
        );
        expect(ctx.ui.toast).toHaveBeenCalledWith(
            "Imported 2 sources from refs.bib",
            expect.objectContaining({ description: "Skipped 1 duplicate already here." })
        );
    });

    it("puts the add box away with its X and with Escape", async () => {
        await mount();
        const addButton = (): HTMLButtonElement =>
            [...document.querySelectorAll<HTMLButtonElement>("[data-slot=library-bar] button")].find(
                (button) => button.textContent?.trim() === "Add"
            )!;
        const box = (): HTMLElement | null => document.querySelector("[data-slot=import-box]");

        addButton().click();
        await settle();
        box()!.querySelector<HTMLButtonElement>("button[aria-label=Close]")!.click();
        await nextTick();
        expect(box()).toBeNull();

        addButton().click();
        await settle();
        box()!
            .querySelector("textarea")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await nextTick();
        expect(box()).toBeNull();
    });

    it("keeps the search bar out of the scroller, so the scrollbar runs beside the rows only", async () => {
        await mount();
        const search = document.querySelector("input[aria-label='Search this library']")!;
        expect(search).not.toBeNull();
        expect(viewport().contains(search)).toBe(false);
        expect(viewport().contains(drawnRows()[0]!)).toBe(true);
    });
});
