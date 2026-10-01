// @vitest-environment jsdom
import type { ContainerContext } from "@note/plugin-api";
import type { Container, PermissionLevel } from "@note/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import LiteratureView from "../src/views/LiteratureView.vue";

/**
 * A source opens on the paper and changes only on request.
 *
 * The form used to be the page, for a record that is filled once and read for years: twelve boxes,
 * one link, the abstract in a textarea. These say what the page is now — and that the form it hides is
 * still the same form, a press away.
 */

let app: App | undefined;

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver;
});

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

function container(config: Record<string, unknown>, title: string): Container {
    return {
        id: "src",
        type: "literature",
        pluginId: "dev.note.literature",
        parentId: "library",
        sortKey: "a",
        title,
        icon: null,
        color: null,
        ownerId: "owner",
        config,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    } as Container;
}

const resnet = container(
    {
        entryType: "inproceedings",
        citationKey: "he2016deep",
        fields: {
            author: "He, Kaiming and Zhang, Xiangyu",
            year: "2016",
            booktitle: "CVPR",
            pages: "770--778",
            doi: "10.1109/CVPR.2016.90",
            eprint: "1512.03385",
            archiveprefix: "arXiv",
            abstract: "Deeper neural networks are more difficult to train."
        },
        commentId: null
    },
    "Deep Residual Learning for Image Recognition"
);

async function settle(): Promise<void> {
    for (let turn = 0; turn < 6; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await nextTick();
    }
}

async function mount(row: Container, permission: PermissionLevel = "edit"): Promise<ContainerContext> {
    const ctx = {
        containerId: row.id,
        container: ref(row),
        mode: "full",
        permission: ref(permission),
        view: { ref: <T>(_key: string, initial: T) => ref(initial) },
        containers: {
            children: vi.fn(async () => ({ items: [], nextCursor: null })),
            update: vi.fn(async () => row),
            onChanged: () => () => {}
        },
        ui: { open: vi.fn(), toast: vi.fn(), embed: vi.fn(async () => () => {}) },
        log: { warn: vi.fn(), debug: vi.fn() },
        rpc: vi.fn(),
        onDispose: () => {}
    } as unknown as ContainerContext;
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(LiteratureView, { ctx }));
    app.mount(host);
    await settle();
    return ctx;
}

const reader = (): HTMLElement | null => document.querySelector("[data-slot=source-reader]");
const form = (): HTMLElement | null => document.querySelector("[data-slot=source-form]");

describe("a source's page", () => {
    it("opens on the paper, with every identifier a link and no input boxes", async () => {
        await mount(resnet);
        expect(form()).toBeNull();
        expect(reader()!.querySelector("h1")!.textContent).toContain("Deep Residual Learning");
        expect(reader()!.querySelector("[data-slot=source-authors]")!.textContent).toContain("Kaiming He");
        expect(reader()!.textContent).toContain("pp. 770–778");
        expect(reader()!.textContent).toContain("Conference paper");

        const hrefs = [...reader()!.querySelectorAll<HTMLAnchorElement>("a[data-link]")].map((link) => link.href);
        expect(hrefs).toEqual([
            "https://doi.org/10.1109/CVPR.2016.90",
            "https://arxiv.org/abs/1512.03385",
            "https://arxiv.org/pdf/1512.03385"
        ]);
        expect(reader()!.querySelectorAll("input:not([type=file]), textarea")).toHaveLength(0);
    });

    it("switches to the form with Edit, and back with Done or Escape", async () => {
        await mount(resnet);
        reader()!.querySelector<HTMLButtonElement>("[data-testid=source-edit]")!.click();
        await nextTick();
        expect(reader()).toBeNull();
        expect(form()!.querySelector<HTMLInputElement>("input[aria-label=Title]")!.value).toBe(
            "Deep Residual Learning for Image Recognition"
        );

        form()!.querySelector<HTMLButtonElement>("[data-testid=source-done]")!.click();
        await nextTick();
        expect(form()).toBeNull();

        reader()!.querySelector<HTMLButtonElement>("[data-testid=source-edit]")!.click();
        await nextTick();
        form()!
            .querySelector("input[aria-label=Title]")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await nextTick();
        expect(form()).toBeNull();
        expect(reader()).not.toBeNull();
    });

    it("writes what was typed when Done is pressed, without waiting for the pause", async () => {
        const ctx = await mount(resnet);
        reader()!.querySelector<HTMLButtonElement>("[data-testid=source-edit]")!.click();
        await nextTick();
        const year = form()!.querySelector<HTMLInputElement>("#literature-year")!;
        year.value = "2015";
        year.dispatchEvent(new Event("input", { bubbles: true }));
        form()!.querySelector<HTMLButtonElement>("[data-testid=source-done]")!.click();
        await nextTick();
        expect(ctx.containers.update).toHaveBeenCalledWith(
            "src",
            expect.objectContaining({
                config: expect.objectContaining({ fields: expect.objectContaining({ year: "2015" }) })
            })
        );
        expect(reader()!.textContent).toContain("2015");
    });

    it("opens a blank record in the form, where the import box is the way in", async () => {
        await mount(container({}, "Untitled source"));
        expect(reader()).toBeNull();
        expect(form()!.querySelector("[data-slot=import-box]")).not.toBeNull();
    });

    it("hands its Edit and Done to a library around it, and draws neither itself", async () => {
        const adopt = vi.fn(() => () => {});
        const around = document.createElement("div");
        around.addEventListener("literature-host", (event) => {
            (event as CustomEvent<{ host?: unknown }>).detail.host = { showAuthor: vi.fn(), adopt };
        });
        document.body.append(around);
        const ctx = {
            containerId: resnet.id,
            container: ref(resnet),
            mode: "full",
            permission: ref("edit"),
            view: { ref: <T>(_key: string, initial: T) => ref(initial) },
            containers: {
                children: vi.fn(async () => ({ items: [], nextCursor: null })),
                update: vi.fn(async () => resnet),
                onChanged: () => () => {}
            },
            ui: { open: vi.fn(), toast: vi.fn(), embed: vi.fn(async () => () => {}) },
            log: { warn: vi.fn(), debug: vi.fn() },
            rpc: vi.fn(),
            onDispose: () => {}
        } as unknown as ContainerContext;
        const mountPoint = around.appendChild(document.createElement("div"));
        app = createApp(() => h(LiteratureView, { ctx }));
        app.mount(mountPoint);
        await settle();

        expect(adopt).toHaveBeenCalledTimes(1);
        expect(reader()!.querySelector("[data-testid=source-edit]")).toBeNull();
        const controls = (adopt.mock.calls[0] as unknown as [{ edit(): void; editing: { value: boolean } }])[0];
        controls.edit();
        await nextTick();
        expect(controls.editing.value).toBe(true);
        expect(form()!.querySelector("[data-testid=source-done]")).toBeNull();
    });

    it("offers no Edit to somebody who may only read it, and no form even for a blank record", async () => {
        await mount(resnet, "view");
        expect(reader()!.querySelector("[data-testid=source-edit]")).toBeNull();
        app!.unmount();
        document.body.innerHTML = "";
        await mount(container({}, "Untitled source"), "view");
        expect(form()).toBeNull();
    });
});
