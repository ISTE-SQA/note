import { describe, expect, it } from "vitest";
import type { AclService } from "../src/containers/acl.js";
import type { ContainerChangeEvent } from "../src/containers/service.js";
import type { ContainerTypeRegistry } from "../src/containers/registry.js";
import type { CrdtService } from "../src/crdt/service.js";
import type { Logger } from "../src/logger.js";
import type { BusListener, BusMessage } from "../src/ws/bus.js";
import type { ConnectionRegistry } from "../src/ws/gateway.js";
import { SyncHub } from "../src/ws/sync.js";

/**
 * What the hub does with a message from **another instance**.
 *
 * No sockets and no database: the bus branch's whole job is to turn one process's event back into
 * the same work the process that made the change already did locally, so what it is given is faked
 * and what it does with it is the assertion.
 */

/** A bus whose `publish` delivers, which is what a *remote* instance's publish looks like from here. */
class RemoteBus {
    readonly instanceId = "instance-under-test";
    private readonly listeners = new Set<BusListener>();

    publish(topic: string, header: Record<string, unknown>): void {
        const message: BusMessage = { origin: "some-other-instance", topic, header };
        for (const listener of this.listeners) {
            listener(message);
        }
    }

    subscribe(listener: BusListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    onGap(): () => void {
        return () => undefined;
    }

    async close(): Promise<void> {
        this.listeners.clear();
    }
}

/** Nobody is connected here, so the nudge fan-out is a no-op and only the row push is observable. */
const registry = { all: () => [], services: () => [], forUser: () => [] } as unknown as ConnectionRegistry;
const log = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} } as unknown as Logger;

function hub(bus: RemoteBus): SyncHub {
    return new SyncHub(
        registry,
        { onRepaired: () => () => undefined } as unknown as CrdtService,
        { resolve: async () => undefined } as unknown as AclService,
        {} as unknown as ContainerTypeRegistry,
        bus,
        log
    );
}

describe("a container change from another instance", () => {
    it("pushes the row, not only the nudge", async () => {
        /*
         * The gap this closes. `container.changed` has always crossed the bus, but only as the
         * `containerChanged` nudge — the row went to local sockets and stopped there. That was
         * invisible at one replica and would not have been at two: since ADR 0135 the shell and the
         * desktop copy are fed by the row, so a reader attached to the *other* instance would have
         * gone on showing the old title until it reconnected.
         */
        const bus = new RemoteBus();
        const seen: ContainerChangeEvent[] = [];
        const sync = hub(bus);
        sync.onContainerChanged = (event) => seen.push(event);
        sync.start();

        bus.publish("container.changed", {
            channel: "system",
            type: "containerChanged",
            containerId: "019f0000-0000-7000-8000-0000000000aa",
            parentId: "019f0000-0000-7000-8000-0000000000bb",
            change: "updated"
        });
        // The branch hands the event on synchronously; the fan-out it also starts is what is async.
        await Promise.resolve();

        expect(seen).toEqual([
            {
                containerId: "019f0000-0000-7000-8000-0000000000aa",
                parentId: "019f0000-0000-7000-8000-0000000000bb",
                change: "updated"
            }
        ]);
        sync.stop();
    });

    it("carries a missing parent as null rather than as the string it arrived without", async () => {
        const bus = new RemoteBus();
        const seen: ContainerChangeEvent[] = [];
        const sync = hub(bus);
        sync.onContainerChanged = (event) => seen.push(event);
        sync.start();

        bus.publish("container.changed", {
            channel: "system",
            type: "containerChanged",
            containerId: "019f0000-0000-7000-8000-0000000000aa",
            parentId: null,
            change: "created"
        });
        await Promise.resolve();

        expect(seen[0]?.parentId).toBeNull();
        sync.stop();
    });

    it("ignores a change kind it has never heard of", async () => {
        // A rolling upgrade means the instance that published this need not be the same build. A kind
        // this one does not know is not something it can decide a push for, and guessing would mean
        // pushing a row on an event whose meaning it does not have.
        const bus = new RemoteBus();
        const seen: ContainerChangeEvent[] = [];
        const sync = hub(bus);
        sync.onContainerChanged = (event) => seen.push(event);
        sync.start();

        bus.publish("container.changed", {
            channel: "system",
            type: "containerChanged",
            containerId: "019f0000-0000-7000-8000-0000000000aa",
            parentId: null,
            change: "sharded"
        });
        await Promise.resolve();

        expect(seen).toEqual([]);
        sync.stop();
    });
});

/**
 * A container destroyed outright — a link, a heading typed away, a purge — has no row for the ACL to
 * walk, so its nudge reached nobody and every open view kept showing it (2026-12-14). Whoever may read
 * the parent is told instead.
 */
describe("a container that was destroyed", () => {
    const parentId = "019f0000-0000-7000-8000-0000000000bb";
    const containerId = "019f0000-0000-7000-8000-0000000000aa";

    function connectedHub(readable: Set<string>) {
        const sent: unknown[] = [];
        const connection = {
            principal: { userId: "019f0000-0000-7000-8000-0000000000cc" },
            sendRaw: (frame: unknown) => sent.push(frame)
        };
        const sync = new SyncHub(
            { all: () => [connection], services: () => [], forUser: () => [] } as unknown as ConnectionRegistry,
            { onRepaired: () => () => undefined } as unknown as CrdtService,
            {
                resolve: async (_user: string, id: string) => (readable.has(id) ? "edit" : undefined)
            } as unknown as AclService,
            {} as unknown as ContainerTypeRegistry,
            new RemoteBus(),
            log
        );
        return { sync, sent };
    }

    it("is announced to a reader of its parent", async () => {
        const { sync, sent } = connectedHub(new Set([parentId]));
        await sync.announceContainerChange({ containerId, parentId, change: "deleted" });
        expect(sent).toEqual([
            { channel: "system", type: "containerChanged", containerId, parentId, change: "deleted" }
        ]);
    });

    it("is not announced to somebody who could read neither", async () => {
        const { sync, sent } = connectedHub(new Set());
        await sync.announceContainerChange({ containerId, parentId, change: "deleted" });
        expect(sent).toEqual([]);
    });

    it("does not widen an ordinary change to the parent's readers", async () => {
        const { sync, sent } = connectedHub(new Set([parentId]));
        await sync.announceContainerChange({ containerId, parentId, change: "updated" });
        expect(sent).toEqual([]);
    });
});
