import type { PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";

/**
 * What the tree already holds about a site: a number out of a mirrored container's config, and the
 * site's children sorted into page rows and drawers.
 *
 * A module of its own because the containers are the mirror's state (see `mirror.ts`), and both the
 * page pass and the category pass read that state the same way.
 */

/** The config value at `key` when it is a number; undefined for anything else, or nothing. */
export function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

/** The page containers under a site, by upstream page id, and the two drawers if they exist. */
export async function readTree(
    client: PluginServiceClient,
    siteId: string
): Promise<{ existing: Map<number, Container>; media?: Container; categories?: Container }> {
    const existing = new Map<number, Container>();
    let media: Container | undefined;
    let categories: Container | undefined;
    for await (const child of client.iterateChildren(siteId)) {
        const pageId = numberAt(child, "pageId");
        if (pageId !== undefined) {
            existing.set(pageId, child);
        }
        if (child.type === "mediawiki-media") {
            media = child;
        }
        if (child.type === "mediawiki-categories") {
            categories = child;
        }
    }
    return { existing, media, categories };
}
