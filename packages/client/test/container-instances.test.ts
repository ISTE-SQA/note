import {
    containerInstance,
    containerInstanceCount,
    pendingRevealCount,
    registerContainerInstance,
    whenContainerShown,
    type ContainerInstance
} from "@/state/container-instances";
import type { ContainerContext, ContainerTypeImpl } from "@note/plugin-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

/**
 * The registry of mounted plugin instances (ADR 0059), and the queue capture needs (ADR 0060).
 *
 * This is the first thing in the shell that holds a reference to a live plugin instance, so what is
 * worth asserting is mostly about *letting go*: a leaked entry pins a whole Vue application and a CRDT
 * subscription for a tab that has closed.
 */

const releases: (() => void)[] = [];

afterEach(() => {
    releases.splice(0).forEach((release) => release());
});

function mount(viewKey: string, containerId: string): ContainerInstance {
    const instance: ContainerInstance = {
        viewKey,
        containerId,
        type: "probe",
        ctx: { containerId } as unknown as ContainerContext,
        impl: { type: "probe" } as ContainerTypeImpl
    };
    releases.push(registerContainerInstance(instance));
    return instance;
}

describe("the registry", () => {
    it("hands back what was registered, and forgets it on release", () => {
        const instance = mount("tab:1", "a");
        expect(containerInstance("tab:1")).toBe(instance);

        releases.pop()!();
        expect(containerInstance("tab:1")).toBeUndefined();
        expect(containerInstanceCount()).toBe(0);
    });

    it("does not let a stale release delete the instance that replaced it", () => {
        // A remount registers the new instance before the old one's deferred teardown runs — see the
        // `nextTick` in `ContainerHost.fail`. A release that did not check would delete the live one.
        const first = mount("tab:1", "a");
        const releaseFirst = releases.pop()!;
        const second = mount("tab:1", "a");

        releaseFirst();
        expect(containerInstance("tab:1")).toBe(second);
        expect(containerInstance("tab:1")).not.toBe(first);
    });
});

describe("waiting for a container", () => {
    it("runs straight away when there is one", () => {
        const instance = mount("tab:1", "a");
        const show = vi.fn();

        whenContainerShown("a", show);
        expect(show).toHaveBeenCalledWith(instance);
        expect(pendingRevealCount()).toBe(0);
    });

    it("waits for a tab that is still opening, and fires once it is", async () => {
        // Capture opens a container and then asks it to show a descendant, and those are not
        // simultaneous: the tab appears before the plugin's bundle has necessarily finished loading.
        const show = vi.fn();
        whenContainerShown("a", show);
        expect(show).not.toHaveBeenCalled();
        expect(pendingRevealCount()).toBe(1);

        const instance = mount("tab:1", "a");
        // On the next tick: the host registers before it mounts the plugin, so a waiter called now
        // would run before the plugin's own component had published anything for it to reach.
        expect(show).not.toHaveBeenCalled();
        await nextTick();
        expect(show).toHaveBeenCalledWith(instance);
        expect(pendingRevealCount()).toBe(0);
    });

    it("sees the instance as live from inside the callback", async () => {
        // The map is written before the waiter runs, so anything the callback asks about this view —
        // `revealOrOpen` does exactly that — finds it rather than racing its own arrival.
        let seen: ContainerInstance | undefined;
        whenContainerShown("a", () => {
            seen = containerInstance("tab:1");
        });
        const instance = mount("tab:1", "a");
        await nextTick();
        expect(seen).toBe(instance);
    });

    it("keeps only the most recent request for a container", async () => {
        // Two hits clicked into the same client in a row mean the second one.
        const first = vi.fn();
        const second = vi.fn();
        whenContainerShown("a", first);
        whenContainerShown("a", second);

        mount("tab:1", "a");
        await nextTick();
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledOnce();
    });

    it("can be cancelled by a caller that stopped caring", async () => {
        const show = vi.fn();
        whenContainerShown("a", show)();
        expect(pendingRevealCount()).toBe(0);

        mount("tab:1", "a");
        await nextTick();
        expect(show).not.toHaveBeenCalled();
    });

    /**
     * **The tab, never an embed of the same container** (ADR 0087).
     *
     * Capture opens a container *in a tab* and then asks it to show a descendant. A second instance of
     * that container embedded in some other view — `UiApi.embed` registers one, keyed under its host —
     * is not that tab, and it is very often the thing that was clicked: an agenda in the margin of a
     * document, whose row opens the calendar. Handing the reveal to it scrolled the page the reader
     * was on and left the tab that had just opened showing today.
     */
    it("ignores an embedded instance of the same container", async () => {
        mount("tab:9/a", "a");
        const show = vi.fn();

        whenContainerShown("a", show);
        expect(show).not.toHaveBeenCalled();
        expect(pendingRevealCount()).toBe(1);

        // And it goes on waiting through a second embed, which is what a page with two of them does.
        mount("tab:9/a", "a");
        await nextTick();
        expect(show).not.toHaveBeenCalled();

        const tab = mount("tab:2", "a");
        await nextTick();
        expect(show).toHaveBeenCalledWith(tab);
    });
});
