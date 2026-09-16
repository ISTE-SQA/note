import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { sectionsOf } from "../src/lib/rooms";

/**
 * The rail's order (`lib/rooms.ts`): newest conversation first in every section, the way RocketChat's
 * own sidebar has it — which is the order the rail did not have, and was asked for.
 */

function container(id: string, type: string, title: string, config: Record<string, unknown>): Container {
    return {
        id,
        type,
        pluginId: "dev.note.rocketchat",
        parentId: null,
        sortKey: id,
        title,
        icon: null,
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
    };
}

const channels = container("g1", "rocketchat-group", "Channels", { group: "channels" });
const room = (title: string, lastAt?: string): Container =>
    container(`r-${title}`, "rocketchat-channel", title, { kind: "c", ...(lastAt ? { lastAt } : {}) });

describe("the rail's order", () => {
    it("puts the room something was said in most recently first", () => {
        const [section] = sectionsOf([
            {
                container: channels,
                rooms: [
                    room("backlog", "2026-08-13T18:33:47.150Z"),
                    room("random", "2026-09-13T01:26:40.000Z"),
                    room("deployments", "2026-09-10T00:16:21.766Z")
                ]
            }
        ]);

        expect(section!.rooms.map((row) => row.container.title)).toEqual(["random", "deployments", "backlog"]);
    });

    it("sends a room with no time to the bottom, and breaks a tie by name", () => {
        const [section] = sectionsOf([
            {
                container: channels,
                rooms: [
                    room("zulu"),
                    room("Alpha"),
                    room("mike", "2026-08-01T00:00:00.000Z"),
                    room("bravo", "2026-08-01T00:00:00.000Z")
                ]
            }
        ]);

        expect(section!.rooms.map((row) => row.container.title)).toEqual(["bravo", "mike", "Alpha", "zulu"]);
    });
});
