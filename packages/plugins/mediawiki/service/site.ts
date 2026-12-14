import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { PluginRpcEnvelope } from "@note/protocol";

/** What these need of the platform: a container by id, at the service's authority. */
type Containers = Pick<PluginServiceClient, "getContainer">;

/**
 * The site a container belongs to: itself, or whatever is above it.
 *
 * A walk rather than "the parent", because a category is two levels down — site → `Categories` → the
 * category — and it now has a view of its own with a "check for changes" button in it. Taking the
 * parent answered that press with the drawer, which is not a site and threw. Bounded, because a
 * parent chain is only ever trusted as far as it is short.
 */
export async function siteOf(client: Containers, containerId: string): Promise<string> {
    let container = await client.getContainer(containerId);
    for (let hops = 0; hops < 4 && container.type !== "mediawiki-site" && container.parentId; hops += 1) {
        container = await client.getContainer(container.parentId);
    }
    if (container.type !== "mediawiki-site") {
        throw new Error("That container is not inside a wiki site");
    }
    return container.id;
}

/**
 * The site a **site-wide** action acts on, when the caller may act on the site; undefined otherwise.
 *
 * The platform checks the caller's permission on the container the action was sent to and nothing
 * above it, and a page can be shared on its own (ADR 0112). So `refresh`, the fetch jobs, `stop`, the
 * wiki's search and mirror-on-demand, all of which act on the whole wiki with the owner's credential,
 * used to be reachable from one shared page (security review 2026-12-14, H3). They are answered now
 * when sent to the site itself, which the platform has checked, or by the site's owner, who holds it
 * whatever was clicked — and whose cached page views from before this still send them to a page.
 */
export async function siteIfMayActOn(client: Containers, envelope: PluginRpcEnvelope): Promise<string | undefined> {
    const siteId = await siteOf(client, envelope.containerId);
    if (siteId === envelope.containerId) {
        return siteId;
    }
    const site = await client.getContainer(siteId);
    return site.ownerId === envelope.userId ? siteId : undefined;
}

/** {@link siteIfMayActOn}, refusing where it answers nothing. */
export async function siteActedOn(client: Containers, envelope: PluginRpcEnvelope): Promise<string> {
    const siteId = await siteIfMayActOn(client, envelope);
    if (!siteId) {
        throw new Error("That acts on the whole wiki, so it has to be asked of the wiki itself");
    }
    return siteId;
}
