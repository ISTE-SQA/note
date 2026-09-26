import { ContainerTree } from "@note/container-model";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { App, FakeServer, Win, delay, reservePort, until } from "./harness/peers.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The same question as `convergence.test.ts`, asked by something that does not know the answer.
 *
 * Three peers, five ways to interrupt them and any order at all is a space no story-shaped test
 * covers: every named case in the other file is one path through it, chosen because somebody thought
 * of it. This walks the space with a seeded generator and asserts the two properties that have to
 * hold whatever it chose.
 *
 * **The invariant, stated once.** Every edit is a distinct token, and a token counts as *accepted*
 * the moment this process's own document holds it — that is the durability claim the whole design
 * makes (ADR 0042: "an edit is safe the moment it reaches this process"). So:
 *
 * 1. **Nothing accepted is ever lost.** Whatever the run did to the app afterwards — killed it
 *    mid-typing, took the network away, dropped the socket without a word — every accepted token is
 *    in the server's document at the end.
 * 2. **Everybody ends up holding the same thing.** Not just the same set of tokens: the same string,
 *    because a CRDT that converged on different orderings in different peers has not converged.
 *
 * Seeds are fixed and listed, so a failure is a failure somebody can run again. A generator that
 * chose a fresh seed per run would find more and report none of it twice.
 */

/** A tiny deterministic generator — mulberry32. Reproducibility is the whole point. */
function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const containers = [
    "01a00000-0000-7000-8000-0000000000a1",
    "01a00000-0000-7000-8000-0000000000a2",
    "01a00000-0000-7000-8000-0000000000a3"
];

interface World {
    app: App;
    server: FakeServer | undefined;
    /** Whether the one server is listening. Distinct from whether it exists — it keeps its documents. */
    running: boolean;
    windows: Win[];
    /** Every token this process has been seen to hold. None of these may go missing. */
    accepted: Set<string>;
    port: number;
    dir: string;
}

/**
 * One run: a hundred-odd steps of a random walk, then everything put back and left to settle.
 *
 * The steps are deliberately weighted towards typing — an interruption every third action is already
 * far past anything a real machine does, and a walk that spends its budget reconnecting never gets
 * far enough to have anything to lose.
 */
async function walk(seed: number, steps: number): Promise<void> {
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

    const dir = tempDir(`note-walk-${seed}-`);
    const port = await reservePort();
    const world: World = {
        app: await App.launch(dir, `http://127.0.0.1:${port}`),
        server: undefined,
        running: false,
        windows: [],
        accepted: new Set(),
        port,
        dir
    };
    let token = 0;

    try {
        for (let step = 0; step < steps; step += 1) {
            const roll = next();
            if (roll < 0.42) {
                await type(world, pick(containers), `[${seed}.${token++}]`);
            } else if (roll < 0.52) {
                await openWindow(world);
            } else if (roll < 0.58) {
                closeWindow(world, pick(world.windows));
            } else if (roll < 0.68) {
                await toggleServer(world);
            } else if (roll < 0.74) {
                if (world.running) {
                    world.server?.dropSockets();
                }
            } else if (roll < 0.8) {
                await restart(world, next() < 0.5);
            } else if (roll < 0.86) {
                editElsewhere(world, pick(containers), `{${seed}.${token++}}`);
            } else if (roll < 0.94) {
                /*
                 * A burst nobody waits for, so the next interruption lands **mid-flight**.
                 *
                 * Every other write here is awaited until this process holds it, which is what makes
                 * it accepted and therefore owed. These are not: they may be lost, and the point of
                 * them is that a crash can arrive between the frame leaving the window and anything
                 * on this side having finished with it. What still has to hold is the second
                 * invariant — whatever did arrive is the same on every peer at the end.
                 */
                await burst(world, pick(containers), seed, () => token++);
            } else {
                await delay(Math.floor(next() * 40));
            }
        }

        // Everything back, and left alone until it stops moving.
        await settle(world);

        for (const containerId of containers) {
            const here = world.app.text(containerId);
            const there = world.server!.text(containerId);
            for (const marker of world.accepted) {
                if (!marker.includes(shortId(containerId))) {
                    continue;
                }
                expect(here, `seed ${seed}: the app lost ${marker}`).toContain(marker);
                expect(there, `seed ${seed}: the server never got ${marker}`).toContain(marker);
            }
            expect(there, `seed ${seed}: app and server disagree about ${containerId}`).toBe(here);
            for (const win of world.windows) {
                // Only a window that actually asked for this document. One that never subscribed has
                // an empty document by design, and comparing it would be asserting that a tab shows
                // a page nobody opened.
                if (win.subscribed.has(`${containerId}|content`)) {
                    expect(win.text(containerId), `seed ${seed}: a window disagrees about ${containerId}`).toBe(here);
                }
            }
        }
    } finally {
        for (const win of world.windows) {
            win.close();
        }
        await world.app.quit().catch(() => undefined);
        await world.server?.stop();
    }
}

/** The last four characters of a container id, which is how a token says which document it is for. */
const shortId = (containerId: string): string => containerId.slice(-4);

/**
 * Types into a document from a window, and waits until this process has it.
 *
 * The wait is what makes the token *accepted*: until the gateway's own peer holds it, nothing has
 * promised anything about it, and a crash a moment later is allowed to lose it.
 */
async function type(world: World, containerId: string, marker: string): Promise<void> {
    if (world.windows.length === 0) {
        await openWindow(world);
    }
    const win = world.windows[world.windows.length - 1]!;
    const key = `${marker}${shortId(containerId)} `;
    if (!win.subscribed.has(`${containerId}|content`)) {
        await win.subscribe(containerId);
    }
    win.write(containerId, (doc) => doc.getText("content").insert(0, key));
    await until(() => world.app.text(containerId).includes(key), `${key} to reach the peer`, 10_000);
    world.accepted.add(key);
}

/** Several keystrokes fired off with nothing awaited. See the caller for why. */
async function burst(world: World, containerId: string, seed: number, nextToken: () => number): Promise<void> {
    if (world.windows.length === 0) {
        await openWindow(world);
    }
    const win = world.windows[world.windows.length - 1]!;
    if (!win.subscribed.has(`${containerId}|content`)) {
        await win.subscribe(containerId);
    }
    for (let index = 0; index < 4; index += 1) {
        win.write(containerId, (doc) =>
            doc.getText("content").insert(0, `(${seed}.${nextToken()})${shortId(containerId)} `)
        );
    }
}

/** Somebody else, on another machine, editing the same document. */
function editElsewhere(world: World, containerId: string, marker: string): void {
    if (!world.server || !world.running) {
        return;
    }
    const key = `${marker}${shortId(containerId)} `;
    world.server.editElsewhere(containerId, (doc) => doc.getText("content").insert(0, key));
}

async function openWindow(world: World): Promise<void> {
    if (world.windows.length >= 3) {
        return;
    }
    world.windows.push(await Win.open(world.app, "token", `window-${world.windows.length + 1}`));
}

function closeWindow(world: World, win: Win | undefined): void {
    if (!win || world.windows.length === 0) {
        return;
    }
    win.close();
    world.windows = world.windows.filter((other) => other !== win);
}

/**
 * The server going away and coming back — **the same server**, which is the part that matters.
 *
 * A fresh `FakeServer` would come back with no documents at all, which is not a server restarting,
 * it is an instance restored from nothing. That is a real scenario and it is somebody else's (ADR
 * 0122, and the push that re-adopts every document); modelling it here made this walk fail for a
 * reason that has nothing to do with what it is measuring.
 */
async function toggleServer(world: World): Promise<void> {
    world.server ??= new FakeServer(world.port);
    if (world.running) {
        await world.server.stop();
        world.running = false;
        return;
    }
    await world.server.start();
    world.running = true;
}

/**
 * The app going away and coming back, with or without a clean exit.
 *
 * Every window goes with it — a process that is gone is not answering its loopback port — which is
 * exactly the state that used to strand offline work: the relaunched gateway watches nothing, and
 * unless somebody reopens that very document nobody ever offers it upstream.
 */
async function restart(world: World, cleanly: boolean): Promise<void> {
    for (const win of world.windows) {
        win.close();
    }
    world.windows = [];
    if (cleanly) {
        await world.app.quit();
    } else {
        await world.app.crash();
    }
    await world.app.relaunch(`http://127.0.0.1:${world.port}`);
}

/**
 * Everything back on, and waited out.
 *
 * **It subscribes to nothing**, and that restraint is the whole value of the assertion that follows.
 * Opening every document from a window would re-establish every upstream subscription by hand, which
 * is precisely the work the app is supposed to do for itself: an earlier version of this file did
 * exactly that and was green with the stranding bug still in the tree, because it had quietly
 * repaired the thing it was measuring. One window, for the access token the gateway can only get
 * from a window, and nothing else.
 */
async function settle(world: World): Promise<void> {
    if (!world.running) {
        await toggleServer(world);
    }
    if (world.windows.length === 0) {
        await openWindow(world);
    }
    await until(() => world.app.gateway.online, "the app to reach the server", 30_000);

    // Quiet: nothing on any peer has moved for a stretch, twice over.
    let previous = "";
    for (let round = 0; round < 200; round += 1) {
        const now = [
            ...containers.map((id) => world.app.text(id)),
            ...containers.map((id) => world.server!.text(id)),
            ...world.windows.flatMap((win) => containers.map((id) => win.text(id)))
        ].join("|");
        if (now === previous && round > 4) {
            return;
        }
        previous = now;
        await delay(100);
    }
}

describe("a random walk over everything that can interrupt a sync", () => {
    // Fixed rather than generated: a seed that finds something has to be runnable again.
    for (const seed of [1, 7, 42, 1337, 2184, 20260908]) {
        it(`converges and loses nothing, seed ${seed}`, async () => {
            await walk(seed, 90);
        }, 180_000);
    }
});

/**
 * Two machines and one tree, which is where structure offline actually has to converge.
 *
 * A document has one writer at a time in practice; a containment tree has as many writers as there
 * are machines, and none of them is asking a server for permission while it is disconnected. ADR
 * 0042 writes a move and a trashing into the tree document and queues **neither**, on the reasoning
 * that the document is what converges — so this is the test of that reasoning, with both machines
 * taken away and brought back at random.
 *
 * The comparison is the placement of every container, not a string: a tree that agrees on the set of
 * nodes and disagrees about which parent one of them is under has not converged.
 */
const rootId = "01a00000-0000-7000-8000-0000000000ff";
const nodes = [
    "01a00000-0000-7000-8000-0000000000b1",
    "01a00000-0000-7000-8000-0000000000b2",
    "01a00000-0000-7000-8000-0000000000b3",
    "01a00000-0000-7000-8000-0000000000b4"
];

/**
 * What a tree says, reduced to something two peers can be compared on.
 *
 * `also` carries the containers the walk made offline, so a node two machines created concurrently
 * under the same parent is compared like any other rather than being invisible to the assertion.
 */
function shape(doc: LoroDoc, also: readonly string[] = []): string {
    const tree = new ContainerTree(doc, rootId);
    return [...nodes, ...[...also].sort()]
        .map((id) => {
            const placement = tree.placementOf(id);
            if (!placement) {
                return `${id.slice(-4)}:-:-`;
            }
            const parent = placement.parentId ? placement.parentId.slice(-4) : "root";
            return `${id.slice(-4)}:${parent}:${placement.deletedAt ? "x" : "."}`;
        })
        .join(" ");
}

/** The tree as the server would have handed it over: a root with four things directly in it. */
function seedTree(): LoroDoc {
    const doc = new LoroDoc();
    const tree = new ContainerTree(doc, rootId);
    tree.root();
    for (const id of nodes) {
        tree.place(id, rootId);
    }
    doc.commit();
    return doc;
}

async function seedMachine(app: App, seed: LoroDoc): Promise<void> {
    app.documents.apply(rootId, "tree", seed.export({ mode: "snapshot" }));
    app.store.put("/api/container-types", {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(JSON.stringify([{ type: "document", pluginId: "dev.note.document" }]))
    });
    for (const id of [rootId, ...nodes]) {
        app.store.put(`/api/containers/${id}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(
                JSON.stringify({
                    id,
                    type: id === rootId ? "directory" : "document",
                    title: id.slice(-2),
                    parentId: id === rootId ? null : rootId,
                    ownerId: "me"
                })
            )
        });
    }
    await Promise.resolve();
}

async function structuralWalk(seed: number, steps: number): Promise<void> {
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const port = await reservePort();
    const url = `http://127.0.0.1:${port}`;
    const server = new FakeServer(port);
    server.documentsToAnnounce = [{ containerId: rootId, kind: "tree" }];
    await server.start();

    const tree = seedTree();
    server.doc(rootId, "tree").import(tree.export({ mode: "snapshot" }));
    const machines = [
        await App.launch(tempDir(`note-tree-a-${seed}-`), url, true),
        await App.launch(tempDir(`note-tree-b-${seed}-`), url, true)
    ];
    const windows: (Win | undefined)[] = [undefined, undefined];
    const created = new Set<string>();
    let running = true;

    /** A machine needs a window for its access token, which is the one thing it cannot invent. */
    const wake = async (index: number): Promise<void> => {
        windows[index] ??= await Win.open(machines[index]!, "token", `window-${index + 1}`);
    };

    try {
        for (const app of machines) {
            await seedMachine(app, tree);
        }
        await wake(0);
        await wake(1);

        for (let step = 0; step < steps; step += 1) {
            const index = next() < 0.5 ? 0 : 1;
            const app = machines[index]!;
            const roll = next();
            if (roll < 0.35) {
                await app.containers.move(pick(nodes), next() < 0.5 ? rootId : pick(nodes), undefined);
            } else if (roll < 0.5) {
                await app.containers.remove(pick(nodes));
            } else if (roll < 0.56) {
                await app.containers.update(pick(nodes), { title: `t${step}` });
            } else if (roll < 0.62) {
                // A container made with no server: a node in the tree document **and** a queued call
                // (ADR 0042). Both halves have to survive whatever happens next.
                const made = await app.containers.create({
                    type: "document",
                    parentId: next() < 0.5 ? rootId : pick(nodes),
                    title: `made-${index}-${step}`,
                    icon: null
                });
                created.add(made.id);
            } else if (roll < 0.74) {
                // The machine goes away — cleanly half the time, and not the other half.
                windows[index]?.close();
                windows[index] = undefined;
                /*
                 * **A crash may not roll anything back**, and convergence alone cannot say so.
                 *
                 * Three peers that all lost the same change agree perfectly about a tree that is
                 * missing it, so the final comparison is happy either way. This is the assertion
                 * that is not: with the server down nothing can arrive from anywhere, so whatever
                 * this machine's tree said before the process died it must still say afterwards.
                 *
                 * It is what the offline structural writes had never been asked. They mutated the
                 * document through `open()` and committed on it, which `LocalDocuments` never heard
                 * about — so the change was not logged, was not counted as unsaved, and `flush()` on
                 * a clean quit skipped it too. A move made on a train did not survive closing the lid.
                 *
                 * "Nothing can arrive" holds only once this machine has **seen** its socket close.
                 * A server stopped a moment after fanning out the other machine's change leaves that
                 * frame in this machine's receive buffer, and it is folded in during the quit's own
                 * awaits — so the relaunch correctly knew more than a `before` read too early, one
                 * run in three, depending on the reconnect jitter. `ws` delivers every message ahead
                 * of `close`, so after this wait the tree holds everything it will ever get.
                 */
                if (!running) {
                    await until(() => !app.gateway.online, `seed ${seed}: a machine to notice the server went`);
                }
                const before = running ? undefined : shape(app.documents.open(rootId, "tree"), created);
                if (next() < 0.5) {
                    await app.quit();
                } else {
                    await app.crash();
                }
                await app.relaunch(url);
                if (before !== undefined) {
                    expect(
                        shape(app.documents.open(rootId, "tree"), created),
                        `seed ${seed}: a machine forgot what it did offline, at step ${step}`
                    ).toBe(before);
                }
                await wake(index);
            } else if (roll < 0.86) {
                if (running) {
                    await server.stop();
                    running = false;
                } else {
                    await server.start();
                    running = true;
                }
            } else {
                if (running) {
                    server.dropSockets();
                }
                await delay(Math.floor(next() * 30));
            }
        }

        if (!running) {
            await server.start();
            running = true;
        }
        for (const index of [0, 1]) {
            await wake(index);
        }
        for (const app of machines) {
            await until(() => app.gateway.online, `seed ${seed}: a machine to reach the server`, 30_000);
        }

        // Quiet, on all three peers at once.
        let previous = "";
        for (let round = 0; round < 300; round += 1) {
            const now = [
                shape(server.doc(rootId, "tree"), created),
                ...machines.map((app) => shape(app.documents.open(rootId, "tree"), created))
            ].join("|");
            if (now === previous && round > 6) {
                break;
            }
            previous = now;
            await delay(100);
        }

        const there = shape(server.doc(rootId, "tree"), created);
        expect(shape(machines[0]!.documents.open(rootId, "tree"), created), `seed ${seed}: machine A`).toBe(there);
        expect(shape(machines[1]!.documents.open(rootId, "tree"), created), `seed ${seed}: machine B`).toBe(there);

        /*
         * **And the queue empties, exactly once per item** (ADR 0042).
         *
         * A create made with no server is a call written down with an `Idempotency-Key` generated
         * once, so however many times a crash replayed it, the platform saw each one once. Drained by
         * hand here rather than waited for: the courier's timer is fifteen seconds and this is a
         * question about the queue rather than about when it happens to run.
         */
        for (const app of machines) {
            await app.courier.drain();
        }
        for (const app of machines) {
            expect(app.outbox.pending(), `seed ${seed}: something is still queued`).toEqual([]);
        }
        const posts = server.calls.filter((call) => call.method === "POST" && call.path === "/api/containers");
        expect(new Set(posts.map((call) => call.key)).size, `seed ${seed}: a create was made twice`).toBe(created.size);
    } finally {
        for (const win of windows) {
            win?.close();
        }
        for (const app of machines) {
            await app.quit().catch(() => undefined);
        }
        await server.stop();
    }
}

describe("two machines moving things in one tree", () => {
    for (const seed of [3, 11, 2026, 6272, 8675309]) {
        it(`converges on the same tree, seed ${seed}`, async () => {
            await structuralWalk(seed, 60);
        }, 180_000);
    }
});
