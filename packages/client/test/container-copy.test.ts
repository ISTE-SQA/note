import {
    childrenOf,
    containerPresence,
    ensureContainer,
    findContainer,
    embedsOf,
    listChildrenPage,
    loadRoots,
    resetCopy,
    roots
} from "@/state/containers";
import type { ClientMessage, Container } from "@note/protocol";
import { effectScope, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tree, read out of the copy the socket delivers rather than fetched a level at a time (ADR 0141).
 *
 * What these pin is the half of that decision a test can hold on to: that a read is a lookup, that a
 * container absent from the copy is absent rather than a 404, and that the one reader which still has
 * to ask — a shell scoped to a single container by a render token — still can.
 */
const { sent, listeners, scope, state } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        sent: [] as ClientMessage[],
        listeners: [] as ((message: unknown) => void)[],
        scope: ref<string | undefined>(undefined),
        state: ref<"open" | "closed">("open")
    };
});

const getContainer = vi.fn(async (_id: string) => undefined as unknown as Container);

vi.mock("@/state/auth", () => ({
    api: { getContainer: (id: string) => getContainer(id) },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        on: (listener: (message: unknown) => void) => {
            listeners.push(listener);
            return () => {};
        },
        state,
        scope,
        send: (message: ClientMessage) => sent.push(message)
    }
}));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function container(id: string, parentId: string | null, extra: Partial<Container> = {}): Container {
    return {
        id,
        type: "directory",
        pluginId: "dev.note.directory",
        parentId,
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "me",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null,
        ...extra
    } as Container;
}

function push(rows: Container[], complete = true, references: unknown[] = []): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows,
            removed: [],
            documents: [],
            references,
            watermark: 1,
            complete
        });
    }
}

beforeEach(() => {
    resetCopy();
    sent.length = 0;
    scope.value = undefined;
    state.value = "open";
    getContainer.mockClear();
});

afterEach(() => resetCopy());

describe("a tree read out of the copy", () => {
    it("puts this account's own root first, and the roots other people shared after it", async () => {
        const waiting = loadRoots();
        push([
            container("shared-b", null, { ownerId: "someone", sortKey: "b" }),
            container("mine", null, { sortKey: "z" }),
            container("shared-a", null, { ownerId: "someone", sortKey: "a" })
        ]);
        await waiting;

        // Not the order the rows arrived in and not the sort key's either: the private root is the
        // surface the tree sits on, so it leads whatever its title. That order used to come from
        // `GET /api/containers/roots` and is reconstructed here.
        expect(roots.value.map((root) => root.id)).toEqual(["mine", "shared-a", "shared-b"]);
    });

    it("answers a level from the rows it holds, in the order a listing would have", async () => {
        const waiting = loadRoots();
        push([
            container("root", null),
            container("second", "root", { sortKey: "b" }),
            container("first", "root", { sortKey: "a" })
        ]);
        await waiting;

        expect(childrenOf("root").map((child) => child.id)).toEqual(["first", "second"]);
    });

    it("takes a container that is not in the copy as absent, without asking anybody", async () => {
        const waiting = loadRoots();
        push([container("root", null)]);
        await waiting;

        // The whole readable set is here, so "not in the map" is a statement rather than a guess —
        // and it arrives as an absence rather than as the 404 the platform answers both "gone" and
        // "not yours" with.
        await expect(findContainer("never-heard-of")).resolves.toBeUndefined();
        await expect(ensureContainer("never-heard-of")).rejects.toThrow(/not available/);
        expect(getContainer).not.toHaveBeenCalled();
    });

    it("waits for the copy before calling a container absent", async () => {
        // The bug this pins: a tab restored at startup, or the route the shell boots on, asks before
        // the first batch has landed. "Not in the map" and "not in the map yet" are the same shape,
        // and answering the second as though it were the first reported a perfectly good container as
        // unavailable — and `openContainer` went as far as dropping it from the shortlist for it.
        const asked = ensureContainer("still-coming");
        const found = findContainer("still-coming");
        await Promise.resolve();

        // Asked for by the read itself — a tab can be restored before the sidebar is mounted — and
        // the id it is waiting on is named, so the server sends that row ahead of the scan.
        expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 0, want: ["still-coming"] }]);

        // **The row, not the whole copy.** This frame is not `complete`, and the read still resolves:
        // waiting for completeness here is what made a tab restoring at startup sit through the
        // entire workspace arriving.
        push([container("still-coming", "root")], false);

        await expect(asked).resolves.toMatchObject({ id: "still-coming" });
        await expect(found).resolves.toMatchObject({ id: "still-coming" });
    });

    it("stops waiting when the socket closes, rather than hanging on a copy nobody will finish", async () => {
        state.value = "closed";
        await expect(findContainer("never")).resolves.toBeUndefined();
    });

    it("calls a container absent once the copy is level, and not before", async () => {
        const asked = findContainer("never-arrives");
        await Promise.resolve();
        // Still waiting: an incomplete copy says nothing about what it does not carry.
        push([container("root", null)], false);
        await Promise.resolve();

        push([], true);
        await expect(asked).resolves.toBeUndefined();
    });

    it("reads its one container over HTTP when the socket is scoped to it", async () => {
        // A render token's shell (ADR 0006). `containersSince` is refused for it outright, so this is
        // the one reader in the product for which a container read is still a request.
        scope.value = "the-one";
        getContainer.mockResolvedValue(container("the-one", null));

        await loadRoots();
        expect(sent).toEqual([]);

        await expect(ensureContainer("the-one")).resolves.toMatchObject({ id: "the-one" });
        expect(getContainer).toHaveBeenCalledWith("the-one");
    });

    /**
     * The half of "absence is an answer" that a component holds: the answer has to stay live, because
     * a container can arrive after it was given. Everything that draws one asked once on mount and
     * kept what came back, which was right while a read was a request — a 404 is a refusal, and asking
     * again is refused again — and is wrong now that it is a lookup in a copy that keeps filling.
     */
    describe("presence, which is an answer that can change its mind", () => {
        /** A component's scope, which is where a composable's watcher lives and dies. */
        const scopes: ReturnType<typeof effectScope>[] = [];
        afterEach(() => {
            while (scopes.length > 0) {
                scopes.pop()!.stop();
            }
        });

        function watchPresence(id: string) {
            const owner = effectScope();
            scopes.push(owner);
            return owner.run(() => containerPresence(id))!;
        }

        it("says nothing until the copy is level, and asks for the copy itself", async () => {
            const presence = watchPresence("still-coming");
            expect(presence.value).toBe("loading");

            // Named to the server, the same way a read waiting on one is: an embed can be the first
            // thing in a window that wants a container at all.
            await Promise.resolve();
            expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 0, want: ["still-coming"] }]);

            push([container("still-coming", "root")], false);
            await nextTick();
            expect(presence.value).toBe("present");
        });

        it("stops saying not-yours the moment the row lands", async () => {
            const waiting = loadRoots();
            push([container("root", null)]);
            await waiting;

            // The copy is level and this container is not in it, which is the whole of the answer the
            // card renders as "This is not shared with you".
            const presence = watchPresence("made-in-another-window");
            await nextTick();
            expect(presence.value).toBe("absent");

            /*
             * And then it arrives. This is `/table` in a second window of the same account: the embed's
             * text travels on the document's own sync and the container on the change feed, so the card
             * can be drawn before the row it names exists here. It used to say the container was not
             * shared with the reader who had just made it, until the tab was reloaded.
             */
            push([container("made-in-another-window", "root")]);
            await nextTick();
            expect(presence.value).toBe("present");
        });

        it("goes back to absent when the container is deleted while it is on screen", async () => {
            const waiting = loadRoots();
            push([container("root", null), container("event", "root")]);
            await waiting;

            const presence = watchPresence("event");
            await nextTick();
            expect(presence.value).toBe("present");

            for (const listener of listeners) {
                listener({
                    channel: "sync",
                    type: "containers",
                    rows: [],
                    removed: ["event"],
                    documents: [],
                    references: [],
                    watermark: 2,
                    complete: true
                });
            }
            await nextTick();
            expect(presence.value).toBe("absent");
        });

        it("follows the id it is given", async () => {
            const waiting = loadRoots();
            push([container("root", null), container("here", "root")]);
            await waiting;

            const id = ref("here");
            const owner = effectScope();
            scopes.push(owner);
            const presence = owner.run(() => containerPresence(id))!;
            await nextTick();
            expect(presence.value).toBe("present");

            id.value = "elsewhere";
            await nextTick();
            expect(presence.value).toBe("absent");
        });

        it("asks once, over HTTP, when the socket is scoped to one container", async () => {
            scope.value = "the-one";
            getContainer.mockResolvedValue(container("the-one", null));

            const presence = watchPresence("the-one");
            await nextTick();
            await Promise.resolve();
            expect(presence.value).toBe("present");
            expect(getContainer).toHaveBeenCalledTimes(1);
            // No copy was asked for: `containersSince` is refused for a render token (ADR 0006).
            expect(sent).toEqual([]);
        });
    });

    /**
     * The listing in the pane, and the `children` call every plugin is handed, read from the copy
     * too — so these pin the rules `ContainerService.children` applies in SQL: the order, the
     * tie-break, the title filter that reads through a link, and the keyset.
     */
    describe("a level, paged out of the copy", () => {
        async function level(): Promise<void> {
            const waiting = loadRoots();
            push([
                container("root", null),
                container("beta", "root", { sortKey: "b", title: "Beta", createdAt: "2026-01-02T00:00:00.000Z" }),
                container("alpha", "root", { sortKey: "c", title: "alpha", createdAt: "2026-01-03T00:00:00.000Z" }),
                container("gamma", "root", { sortKey: "a", title: "Gamma", createdAt: "2026-01-01T00:00:00.000Z" })
            ]);
            await waiting;
        }

        it("orders by the fractional index by default, as every listing did before there was a choice", async () => {
            await level();
            const page = await listChildrenPage("root");
            expect(page.items.map((row) => row.id)).toEqual(["gamma", "beta", "alpha"]);
            expect(page.nextCursor).toBeNull();
        });

        it("orders by title through a link, because a category of links has no titles of its own", async () => {
            const waiting = loadRoots();
            push([
                container("root", null),
                container("target", null, { title: "Aardvark" }),
                container("pointer", "root", { title: "", linkTo: "target", sortKey: "z" }),
                container("plain", "root", { title: "Zebra", sortKey: "a" })
            ]);
            await waiting;

            // By sort key the link is last; by title it is first, because the title it is ordered by
            // is the one a reader sees — its target's.
            const page = await listChildrenPage("root", { sort: "title" });
            expect(page.items.map((row) => row.id)).toEqual(["pointer", "plain"]);
        });

        it("filters on the displayed title, and does not treat a typed % as a wildcard", async () => {
            const waiting = loadRoots();
            push([
                container("root", null),
                container("percent", "root", { title: "100% cotton" }),
                container("other", "root", { title: "100 things" })
            ]);
            await waiting;

            const hits = await listChildrenPage("root", { query: "100%" });
            expect(hits.items.map((row) => row.id)).toEqual(["percent"]);
        });

        it("reverses the id tie-break with the direction, so a cursor means the same thing both ways", async () => {
            const waiting = loadRoots();
            push([
                container("root", null),
                container("aaa", "root", { sortKey: "same" }),
                container("bbb", "root", { sortKey: "same" })
            ]);
            await waiting;

            expect((await listChildrenPage("root")).items.map((row) => row.id)).toEqual(["aaa", "bbb"]);
            expect((await listChildrenPage("root", { dir: "desc" })).items.map((row) => row.id)).toEqual([
                "bbb",
                "aaa"
            ]);
        });

        it("pages on the keyset, and says where the next page starts", async () => {
            await level();
            const first = await listChildrenPage("root", { limit: 2 });
            expect(first.items.map((row) => row.id)).toEqual(["gamma", "beta"]);
            expect(first.nextCursor).toBe("beta");

            const second = await listChildrenPage("root", { limit: 2, after: "beta" });
            expect(second.items.map((row) => row.id)).toEqual(["alpha"]);
            expect(second.nextCursor).toBeNull();
        });

        it("ends the walk when the row it was paging from has left the level", async () => {
            await level();
            // Moved or deleted while the walk was running. Starting again from the top would hand the
            // caller the first page a second time and look like progress.
            const page = await listChildrenPage("root", { limit: 2, after: "not-here-any-more" });
            expect(page.items).toEqual([]);
            expect(page.nextCursor).toBeNull();
        });
    });

    /**
     * The embed graph (ADR 0142). It is a hint: what it buys is a head start, and what it must never
     * do is become the thing a page renders from.
     */
    describe("the embed graph", () => {
        it("says what a container embeds, from the edges the copy carried", async () => {
            const waiting = loadRoots();
            push([container("root", null), container("page", "root"), container("drawing", "root")], true, [
                { sourceContainerId: "page", targetContainerId: "drawing", mode: "embed", placement: null }
            ]);
            await waiting;

            expect(embedsOf("page").map((row) => row.id)).toEqual(["drawing"]);
        });

        it("says nothing about a container nothing reported edges for", async () => {
            const waiting = loadRoots();
            push([container("root", null), container("plain", "root")]);
            await waiting;

            // Not "it embeds nothing" — "nobody said". A caller uses this to start work early and
            // discovers the truth by rendering, so an empty answer costs a head start and no more.
            expect(embedsOf("plain")).toEqual([]);
        });

        it("keeps an edge whose target has not arrived yet, and resolves it when it does", async () => {
            const waiting = loadRoots();
            push([container("root", null), container("page", "root")], false, [
                { sourceContainerId: "page", targetContainerId: "late", mode: "embed", placement: null }
            ]);
            await waiting;
            // Rows arrive in id order across pages, so an edge can name a container two pages away.
            expect(embedsOf("page")).toEqual([]);

            push([container("late", "root")]);
            expect(embedsOf("page").map((row) => row.id)).toEqual(["late"]);
        });
    });
});
