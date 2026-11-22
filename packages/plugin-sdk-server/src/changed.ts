import type { Container, ContainerChanged } from "@note/protocol";
import type { PluginServiceClient } from "./client.js";

/**
 * The container a `created` or `updated` event is about, when it is of `type`; `undefined` for any
 * other change, any other type, and a container that can no longer be read — gone again, or never
 * this service's to see. What a mirror's `onContainerChanged` reacts to: a source it mirrors that
 * was just made or reconfigured is worth reading at once, because the person who typed the address
 * is watching the sidebar.
 */
export async function changedContainer(
    event: ContainerChanged,
    client: Pick<PluginServiceClient, "getContainer">,
    type: string
): Promise<Container | undefined> {
    if (event.change !== "created" && event.change !== "updated") {
        return undefined;
    }
    const container = await client.getContainer(event.containerId).catch(() => undefined);
    return container?.type === type ? container : undefined;
}
