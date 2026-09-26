import { UpstreamSearchService } from "../src/containers/upstream.js";
import { InstanceSettingsService } from "../src/instance/settings.js";
import type { Database } from "../src/db/index.js";
import { describe, expect, it, vi } from "vitest";

/**
 * The instance's own policy, and the one place it is enforced (ADR 0062).
 *
 * Unit rather than integration, deliberately. `instance_settings` holds **one row for the whole
 * deployment**, which is exactly the shape the integration suites are built to avoid: they run in
 * parallel against one Postgres and stay out of each other's way by namespacing every row they make
 * behind a per-suite prefix (`vitest.config.ts`). A singleton has no prefix to hide behind, so a suite
 * that set it and a suite that read it would be a coin toss — and a test run against a development
 * database would quietly change what that instance permits, which is worse than a flaky test.
 */

/** Just enough of drizzle's fluent surface for the two statements this service issues. */
function fakeDatabase(): { db: Database; rows: Record<string, unknown>[] } {
    const state: { rows: Record<string, unknown>[] } = { rows: [] };
    const db = {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => state.rows }) }) }),
        insert: () => ({
            values: (value: Record<string, unknown>) => ({
                onConflictDoUpdate: async ({ set }: { set: Record<string, unknown> }) => {
                    state.rows = [state.rows[0] ? { ...state.rows[0], ...set } : value];
                }
            })
        })
    };
    return { db: db as unknown as Database, rows: state.rows };
}

describe("the instance's settings", () => {
    it("answers with the refusing defaults when nobody has ever written the row", async () => {
        const { db } = fakeDatabase();
        // The whole argument for a default-off switch: an instance that has never been configured
        // must behave like one that was configured and then set back, and both must reach nowhere.
        expect(await new InstanceSettingsService(db).read()).toEqual({ upstreamSearch: false, updatedAt: null });
    });

    it("writes the row on the first change and reads it back", async () => {
        const service = new InstanceSettingsService(fakeDatabase().db);
        const saved = await service.update("user-1", { upstreamSearch: true });
        expect(saved.upstreamSearch).toBe(true);
        expect(saved.updatedAt).not.toBeNull();
        expect(await service.read()).toMatchObject({ upstreamSearch: true });
    });

    it("turns it back off again", async () => {
        const service = new InstanceSettingsService(fakeDatabase().db);
        await service.update("user-1", { upstreamSearch: true });
        expect((await service.update("user-1", { upstreamSearch: false })).upstreamSearch).toBe(false);
    });
});

describe("the gate on asking a mirror what it has not fetched", () => {
    /**
     * Stub deps that record what was reached for. Every one of them is a spy rather than a fake,
     * because the assertion this file is really about is a **negative** one: what a refused search
     * did not touch.
     */
    function stub(allowed: boolean) {
        const acl = { require: vi.fn().mockResolvedValue(undefined) };
        const containers = {
            get: vi.fn().mockResolvedValue({ id: "container-1", type: "acct-account", pluginId: "dev.note.acct" })
        };
        const plugins = { callBackend: vi.fn().mockResolvedValue({ hits: [] }) };
        const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const service = new UpstreamSearchService({
            acl,
            containers,
            plugins,
            allowed: async () => allowed,
            log
        } as unknown as ConstructorParameters<typeof UpstreamSearchService>[0]);
        return { service, acl, containers, plugins };
    }

    it("refuses when the instance does not permit it, without resolving the container", async () => {
        const { service, acl, containers, plugins } = stub(false);

        await expect(service.search("user-1", "container-1", { q: "invoice", limit: 10 })).rejects.toThrow(
            /does not search/i
        );
        // The order matters and is asserted rather than assumed: whether this deployment talks to
        // other people's servers is not a fact about a container or a caller, so nothing is looked up.
        expect(containers.get).not.toHaveBeenCalled();
        expect(acl.require).not.toHaveBeenCalled();
        // And above all, the thing the switch exists to stop.
        expect(plugins.callBackend).not.toHaveBeenCalled();
    });

    it("goes on to ask the plugin's service when the instance permits it", async () => {
        const { service, plugins } = stub(true);

        await service.search("user-1", "container-1", { q: "invoice", limit: 10 });
        expect(plugins.callBackend).toHaveBeenCalledWith(
            "dev.note.acct",
            expect.objectContaining({ action: "container.search", permission: "view" })
        );
    });

    /**
     * The half that is easy to leave out: the agent does not go through the route, it calls this
     * method. A gate written in the HTTP layer would be a gate `search_upstream` walks past, so the
     * claim being made here is that there is exactly one door and this is it.
     */
    it("is the same method the agent's search_upstream calls", async () => {
        const { service } = stub(false);
        await expect(service.search("user-1", "container-1", { q: "anything", limit: 8 })).rejects.toThrow(
            /forbidden|does not search/i
        );
    });
});
