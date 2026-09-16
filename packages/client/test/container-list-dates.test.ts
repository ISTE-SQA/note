// @vitest-environment jsdom
import { ContainerList } from "@note/ui/container-list";
import type { Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";

/**
 * The date a listing shows is the thing's own, not the day we copied it (ADR 0182).
 *
 * This column is there to explain the order the rows are in, and the server orders them by
 * `coalesce(source_updated_at, source_created_at, updated_at)` — so a message sent in 2019 and
 * mirrored this afternoon sits in the 2019 place with "2 h" written beside it, which is the one
 * number on screen contradicting the order it is explaining. It read `item.updatedAt` directly,
 * and nothing could see that: the rule lives in `@note/protocol` and is tested there, the sort
 * is tested on the server, and no test had ever mounted the row that draws the answer.
 *
 * Asserted on `<time datetime>` rather than on the words, because "8 yr" is `RelativeTime`'s
 * business and the instant it was handed is this component's.
 */

function container(id: string, extra: Partial<Container> = {}): Container {
    return {
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: "root",
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "me",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: "2026-09-16T12:00:00.000Z",
        updatedAt: "2026-09-16T12:00:00.000Z",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...extra
    } as Container;
}

/** Mirrored this afternoon; sent in 2019 and last edited in 2020. */
const mirrored = container("mirrored", {
    sourceCreatedAt: "2019-02-03T09:00:00.000Z",
    sourceUpdatedAt: "2020-05-06T10:00:00.000Z"
});
/** Ours, with nothing to say about where it came from: both dates are the platform's own. */
const ours = container("ours");

let app: App | undefined;
let host: HTMLElement | undefined;
let observer: typeof globalThis.ResizeObserver;

beforeEach(() => {
    observer = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver;
});

afterEach(() => {
    app?.unmount();
    host?.remove();
    app = undefined;
    host = undefined;
    globalThis.ResizeObserver = observer;
});

/** The instants the listing handed its timestamps, row by row. */
async function shownWhenSortedBy(sort: "updated" | "created"): Promise<string[]> {
    host = document.createElement("div");
    document.body.append(host);
    app = createApp({
        render: () =>
            h(ContainerList, {
                items: [mirrored, ours],
                status: "ready" as const,
                windowed: false,
                searchable: false,
                sortable: false,
                sort
            })
    });
    app.mount(host);
    await nextTick();
    return [...host.querySelectorAll("time")].map((time) => time.getAttribute("datetime") ?? "");
}

describe("the date a listing shows", () => {
    it("is when the thing last changed where it lives, not when we copied it", async () => {
        expect(await shownWhenSortedBy("updated")).toEqual(["2020-05-06T10:00:00.000Z", "2026-09-16T12:00:00.000Z"]);
    });

    it("is when the thing was made, in a listing ordered by creation", async () => {
        expect(await shownWhenSortedBy("created")).toEqual(["2019-02-03T09:00:00.000Z", "2026-09-16T12:00:00.000Z"]);
    });
});
