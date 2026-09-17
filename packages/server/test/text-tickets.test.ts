import { describe, expect, it } from "vitest";
import { TextProjectionService, type TextProjectionDeps } from "../src/containers/text.js";
import type { Logger } from "../src/logger.js";

/**
 * Who may spend a projection ticket (7 September audit, M1; security review 2026-09-17, L10).
 *
 * The ticket is the one credential in the platform that is not a token: it says "this call is part of
 * the walk the platform is currently holding", and it is handed to a plugin service over the network.
 * What is under test is therefore the door itself, with the walk faked — a real projection would need
 * a container of a type whose service answers, which is the half that was never in doubt.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const reader = "019f0000-0000-7000-8000-0000000000ff";
const container = "019f0000-0000-7000-8000-0000000000aa";
const other = "019f0000-0000-7000-8000-0000000000bb";

/** The two private doors this is about: the one that mints a ticket and the one that takes it. */
interface Doors {
    fromService(id: string, type: string, pluginId: string, walk: unknown): Promise<string | undefined>;
    projectForService(pluginId: string, containerId: string, ticket: string): Promise<unknown>;
}

/** Builds the service with only the two dependencies this path touches. */
function serviceWith(callBackend: (pluginId: string, envelope: { payload: { ticket: string } }) => Promise<unknown>) {
    const reached: string[] = [];
    const service = new TextProjectionService({
        plugins: { callBackend },
        acl: {
            require: async (userId: string, containerId: string) => {
                // Far enough: past the ticket, into the walk. What happens after is the projection,
                // which has its own tests.
                reached.push(`${userId}:${containerId}`);
                throw new Error("the walk was entered");
            }
        },
        log
    } as unknown as TextProjectionDeps);
    return { service: service as never as Doors, reached };
}

/** One level of a walk, as `fromService` is handed one. */
const walk = {
    userId: reader,
    depth: 2,
    seen: new Set<string>([container]),
    budget: { left: 10_000, truncated: false },
    expiresAt: Date.now() + 30_000,
    fresh: false,
    forIndex: false
};

describe("a projection ticket", () => {
    it("is unguessable and spendable only by the service it was issued to", async () => {
        let ticket = "";
        let refusal: unknown;
        let mine: unknown;
        const { service, reached } = serviceWith(async (_pluginId, envelope) => {
            ticket = envelope.payload.ticket;
            // Another plugin's service, with a perfectly good token of its own, during this walk.
            refusal = await service
                .projectForService("plugin.b", other, ticket)
                .then(() => undefined)
                .catch((error: unknown) => error);
            mine = await service
                .projectForService("plugin.a", other, ticket)
                .then(() => undefined)
                .catch((error: unknown) => error);
            return { text: "what the service said" };
        });

        const answered = await service.fromService(container, "plugin.a@1", "plugin.a", walk);

        expect(answered).toBe("what the service said");
        // Not `pt_<counter>_<prefix of the container id>`: both halves of that were knowable to
        // anybody holding one ticket of their own and one container id.
        expect(ticket).toMatch(/^pt_[0-9a-f]{32}$/);
        expect(ticket).not.toContain(container.slice(0, 8));
        expect((refusal as Error).message).toMatch(/not valid any more/);
        // The issuing plugin gets past the ticket and into the walk, at the *reader's* authority.
        expect((mine as Error).message).toBe("the walk was entered");
        expect(reached).toEqual([`${reader}:${other}`]);
    });

    it("is forgotten as soon as the call it was issued for is answered", async () => {
        let ticket = "";
        const { service } = serviceWith(async (_pluginId, envelope) => {
            ticket = envelope.payload.ticket;
            return "text";
        });
        await service.fromService(container, "plugin.a@1", "plugin.a", walk);

        await expect(service.projectForService("plugin.a", other, ticket)).rejects.toThrow(/not valid any more/);
    });
});
