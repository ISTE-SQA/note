import type { Container, ContainerChanged } from "@note/protocol";
import type { PluginServiceClient } from "./client.js";

/**
 * The container a `created` or `updated` event is about, when it is of `type`; `undefined` for any
 * other change, any other type, and a container that is gone again (a 404). Any other failure to read
 * it rejects, and lands in `definePluginService`'s handler, which logs it. What a mirror's
 * `onContainerChanged` reacts to: a source it mirrors that was just made or reconfigured is worth
 * reading at once, because the person who typed the address is watching the sidebar.
 */
export async function changedContainer(
    event: ContainerChanged,
    client: Pick<PluginServiceClient, "findContainer">,
    type: string
): Promise<Container | undefined> {
    if (event.change !== "created" && event.change !== "updated") {
        return undefined;
    }
    const container = await client.findContainer(event.containerId);
    return container?.type === type ? container : undefined;
}
