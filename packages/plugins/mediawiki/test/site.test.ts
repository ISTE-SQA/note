import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { siteActedOn, siteIfMayActOn } from "../service/site.js";

/**
 * Security review 2026-12-14, H3: the platform checks the container an action was sent to, and a page
 * can be shared on its own. What acts on the whole wiki is answered for the site, or for its owner.
 */
const rows = new Map<string, Partial<Container>>([
    ["site", { id: "site", type: "mediawiki-site", parentId: "root", ownerId: "owner" }],
    ["page", { id: "page", type: "mediawiki-page", parentId: "site", ownerId: "owner" }],
    ["drawer", { id: "drawer", type: "mediawiki-categories", parentId: "site", ownerId: "owner" }],
    ["category", { id: "category", type: "mediawiki-category", parentId: "drawer", ownerId: "owner" }]
]);
const client = {
    getContainer: async (id: string) => rows.get(id) as Container
} as unknown as PluginServiceClient;

const envelope = (containerId: string, userId: string) =>
    ({ containerId, userId, action: "refresh", containerType: rows.get(containerId)!.type }) as PluginRpcEnvelope;

describe("a site-wide action", () => {
    it("is answered when sent to the site, whoever the platform let through", async () => {
        await expect(siteActedOn(client, envelope("site", "grantee"))).resolves.toBe("site");
    });

    it("is answered from inside the site for its owner", async () => {
        await expect(siteActedOn(client, envelope("page", "owner"))).resolves.toBe("site");
        await expect(siteActedOn(client, envelope("category", "owner"))).resolves.toBe("site");
    });

    it("is refused from a page or a category for anybody else", async () => {
        await expect(siteIfMayActOn(client, envelope("page", "grantee"))).resolves.toBeUndefined();
        await expect(siteActedOn(client, envelope("page", "grantee"))).rejects.toThrow(/whole wiki/);
        await expect(siteActedOn(client, envelope("category", "grantee"))).rejects.toThrow(/whole wiki/);
    });
});
