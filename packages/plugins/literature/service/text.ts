import type { PluginServiceClient } from "@note/plugin-sdk-server";
import { readSource, sourceToText } from "../src/lib/model.js";

/** What the service reads a source through: the platform client, narrowed to the three calls used. */
export type SourceClient = Pick<PluginServiceClient, "getContainer" | "iterateChildren" | "getContainerText">;

/**
 * A source's text (ADR 0036): the citation, the abstract, and then what the reader wrote about it —
 * the same three parts, in the same order, as the browser plugin's own `toText`.
 *
 * **The comment is read only from a page filed under the source, and only inside a walk** (14
 * December review, M1 and M2). `commentId` is a string in the config that anybody who can edit the
 * source can set, and the read is composed at whatever authority the walk began at — the owner's,
 * for the index. The comment page is created as a child of its source (`createProse`, ADR 0021), so
 * the id is resolved among the source's children, the rule `findProse` already applies. With no
 * ticket the platform did not ask, and the record alone is the answer.
 */
export async function sourceProjection(
    client: SourceClient,
    containerId: string,
    ticket: string | undefined
): Promise<string> {
    const container = await client.getContainer(containerId);
    const source = readSource(container.config, container.title);
    const record = sourceToText(source, container.title);
    if (!source.commentId || !ticket || !(await isChild(client, containerId, source.commentId))) {
        return record;
    }
    // The comment is a `document` owned by another plugin. The platform is the only way to ask for
    // it, and the ticket is what keeps the whole read inside one bounded walk.
    const comment = await client
        .getContainerText(source.commentId, ticket)
        .then((answer) => answer.text)
        .catch(() => "");
    return comment.trim() ? `${record}\n\nComment:\n${comment.trim()}` : record;
}

/** Whether `childId` is filed directly under `parentId`; a listing that fails answers no. */
async function isChild(
    client: Pick<PluginServiceClient, "iterateChildren">,
    parentId: string,
    childId: string
): Promise<boolean> {
    try {
        for await (const child of client.iterateChildren(parentId)) {
            if (child.id === childId) {
                return true;
            }
        }
    } catch {
        return false;
    }
    return false;
}
