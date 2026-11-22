import type { Container, PluginRpcEnvelope } from "@note/protocol";
import type { PluginServiceClient } from "./client.js";

/**
 * Whether the caller of an RPC may hand this container to the service as something to send — an
 * attachment to mail, a file to post — though the platform checked only the container the envelope
 * names (ADR 0010): a service's token answers for any container of its types, so an id in a payload
 * carries no permission of its own.
 *
 * Two ways to be allowed: the caller owns it, which by ADR 0112 is the whole of their own space; or
 * it sits at most `depth` parents below the envelope's container, which whoever may act on that
 * container can read. A parent that cannot be read ends the walk as a refusal rather than an error:
 * the question is whether the container is demonstrably reachable, and an unreadable ancestor does
 * not demonstrate it.
 */
export async function ownedOrUnder(
    client: Pick<PluginServiceClient, "getContainer">,
    container: Container,
    envelope: PluginRpcEnvelope,
    depth: number
): Promise<boolean> {
    if (container.ownerId === envelope.userId) {
        return true;
    }
    let parentId = container.parentId;
    for (let hop = 0; parentId !== null && hop < depth; hop += 1) {
        if (parentId === envelope.containerId) {
            return true;
        }
        try {
            parentId = (await client.getContainer(parentId)).parentId;
        } catch {
            return false;
        }
    }
    return false;
}
