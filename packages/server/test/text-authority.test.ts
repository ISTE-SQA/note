import { describe, expect, it } from "vitest";
import { TextProjectionService, type TextProjectionDeps } from "../src/containers/text.js";
import type { Logger } from "../src/logger.js";

/**
 * Whose authority a composed text projection is read, cached and indexed at (14 December review, M2).
 *
 * The indexer projects as the container's owner, and a service composing an answer reads other
 * containers with the walk's ticket. So an id an `edit` grantee wrote into an event's `notesId` put
 * the owner's private document into the index row the grantee reads, and the cache — keyed on the
 * container alone — handed one reader's composed answer to the next. The deps are faked: a container
 * of a plugin type whose service composes from one container inside it and one outside.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const owner = "019f0000-0000-7000-8000-0000000000a0";
const grantee = "019f0000-0000-7000-8000-0000000000b0";
const event = "019f0000-0000-7000-8000-000000000001";
const ownNotes = "019f0000-0000-7000-8000-000000000002";
const elsewhere = "019f0000-0000-7000-8000-000000000003";

const titles: Record<string, string> = { [event]: "Event", [ownNotes]: "Own notes", [elsewhere]: "Private page" };
const parents: Record<string, string> = { [ownNotes]: event };

/**
 * The service, over a fake tree of three containers. `compose` is what the plugin's service does with
 * its ticket; every call to it is counted, which is how a cache hit shows.
 */
function serviceWith(compose: (redeem: (id: string) => Promise<string>, userId: string) => Promise<string>) {
    const asked: string[] = [];
    const service: TextProjectionService = new TextProjectionService({
        containers: {
            row: async (id: string) => ({
                id,
                type: id === event ? "plugin.a-event" : "unowned",
                title: titles[id],
                ownerId: owner,
                updatedAt: new Date(0),
                linkTargetId: null
            })
        },
        types: { ready: async () => new Map([["plugin.a-event", { pluginId: "plugin.a" }]]) },
        acl: {
            require: async () => "view",
            subtreeMembers: async (root: string, candidates: readonly string[]) =>
                new Set(candidates.filter((id) => id === root || parents[id] === root))
        },
        plugins: {
            callBackend: async (_pluginId: string, envelope: { userId: string; payload: { ticket: string } }) => {
                asked.push(envelope.userId);
                const redeem = async (id: string): Promise<string> =>
                    (await service.projectForService("plugin.a", id, envelope.payload.ticket)).text;
                return { text: await compose(redeem, envelope.userId) };
            }
        },
        log
    } as unknown as TextProjectionDeps);
    return { service, asked };
}

describe("an index projection", () => {
    it("composes from inside the indexed container and is refused anything outside it", async () => {
        let outside: unknown;
        const { service } = serviceWith(async (redeem) => {
            outside = await redeem(elsewhere).catch((error: unknown) => error);
            return `event; ${await redeem(ownNotes)}`;
        });

        const indexed = await service.projectForIndex(event);

        expect(indexed.text).toBe("event; Own notes");
        expect((outside as Error).message).toMatch(/only inside the container being indexed/);
    });

    it("still composes from anywhere the reader may read when a person asks", async () => {
        const { service } = serviceWith(async (redeem) => `event; ${await redeem(elsewhere)}`);
        expect((await service.project(owner, event)).text).toBe("event; Private page");
    });
});

describe("the projection cache", () => {
    it("serves a service's composed answer only to the reader it was composed for", async () => {
        const { service, asked } = serviceWith(async (_redeem, userId) => `as seen by ${userId}`);

        expect((await service.project(owner, event)).text).toBe(`as seen by ${owner}`);
        expect((await service.project(owner, event)).text).toBe(`as seen by ${owner}`);
        expect((await service.project(grantee, event)).text).toBe(`as seen by ${grantee}`);
        expect(asked).toEqual([owner, grantee]);
    });

    it("is never written by the indexer's owner-authority walk", async () => {
        const { service, asked } = serviceWith(async (_redeem, userId) => `as seen by ${userId}`);

        await service.projectForIndex(event);
        expect((await service.project(grantee, event)).text).toBe(`as seen by ${grantee}`);
        expect(asked).toEqual([owner, grantee]);
    });
});
