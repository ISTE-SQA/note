import type { Container, SyncContainers } from "@note/protocol";
import { containerSchema } from "@note/protocol";
import { describe, expect, it } from "vitest";
import type { ChangeFeed } from "../src/containers/changes.js";
import { toDto } from "../src/containers/service/dto.js";
import type { ContainerRow } from "../src/db/schema.js";
import type { Logger } from "../src/logger.js";
import { ContainerPush } from "../src/ws/containers.js";
import type { Connection } from "../src/ws/gateway.js";

/**
 * Every row on the wire says which revision it is (2026-12-14).
 *
 * A live push carries no watermark, and a catch-up page read before a change can reach a reader after
 * that change's live frame. Without the row's `rev` a reader cannot tell the two copies apart and
 * keeps whichever came last, which put an older row back over a newer one on screen and in the
 * desktop copy. Both roads carry it: the DTO every route and live frame is built from, and the
 * catch-up page, whose rows the change feed builds without one.
 */

const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const id = "019f0000-0000-7000-8000-0000000000aa";

function containerRow(rev: unknown): ContainerRow {
    return {
        id,
        type: "directory",
        pluginId: "dev.note.core",
        parentId: null,
        sortKey: "a",
        title: "a folder",
        icon: null,
        color: null,
        ownerId: "019f0000-0000-7000-8000-0000000000ff",
        config: null,
        linkTargetId: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...(rev !== undefined && { rev })
    } as unknown as ContainerRow;
}

describe("a container's DTO", () => {
    it("carries the row's revision, and the wire schema reads it both ways", () => {
        const dto = toDto(containerRow(4_200), "edit");

        expect(dto.rev).toBe(4_200);
        // A response schema is encoded as well as decoded (CLAUDE.md), so both directions are checked.
        expect(containerSchema.parse(dto).rev).toBe(4_200);
        expect(containerSchema.encode(dto).rev).toBe(4_200);
    });

    it("reads a revision the driver handed back as a string, as a raw query does", () => {
        expect(toDto(containerRow("98765"), "view").rev).toBe(98_765);
    });

    it("leaves the field out when the row was built without one, rather than saying 0", () => {
        const dto = toDto(containerRow(undefined), "view");

        expect(dto).not.toHaveProperty("rev");
        expect(containerSchema.parse(dto).rev).toBeUndefined();
    });
});

describe("a catch-up page", () => {
    it("puts each change's revision on the row it carries", async () => {
        const sent: SyncContainers[] = [];
        // Not OPEN: the push sends its first frame and stops at the acknowledgement, which is all this asks.
        const connection = {
            principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
            socket: { readyState: 3, OPEN: 1 },
            sendRaw: (frame: SyncContainers) => sent.push(frame)
        } as unknown as Connection;
        const fromFeed: Container = { ...toDto(containerRow(undefined), "edit") };
        const feed = {
            since: async () => ({
                rows: [{ container: fromFeed, rev: 777 }],
                removed: [],
                documents: [],
                watermark: 800,
                now: 800,
                complete: true
            })
        } as unknown as ChangeFeed;
        const containers = { ensureUserRoot: async () => ({ id: "root" }) } as never;

        await new ContainerPush({} as never, feed, containers, log).catchUp(connection, 700);

        expect(sent).toHaveLength(1);
        expect(sent[0]!.rows[0]!.rev).toBe(777);
        expect(sent[0]!.watermark).toBe(800);
    });
});
