import type { Container } from "@note/protocol";

/**
 * Pure tree helpers shared by the sidebar and the server. Nothing here touches the network or the
 * database: given a flat list of containers, produce the shapes the UI and move validation need.
 */

export interface TreeNode {
    container: Container;
    children: TreeNode[];
}

/** Sibling order is the fractional sort key, ties broken by id so the result is deterministic. */
export function compareSiblings(a: { sortKey: string; id: string }, b: { sortKey: string; id: string }): number {
    if (a.sortKey === b.sortKey) {
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    return a.sortKey < b.sortKey ? -1 : 1;
}

/**
 * Builds a forest from a flat list. Containers whose parent is absent from the list become roots of
 * their own — a partially loaded tree is the normal state of a lazily expanded sidebar, not an error.
 */
export function buildForest(containers: readonly Container[]): TreeNode[] {
    const nodes = new Map<string, TreeNode>();
    for (const container of containers) {
        nodes.set(container.id, { container, children: [] });
    }

    const roots: TreeNode[] = [];
    for (const node of nodes.values()) {
        const parentId = node.container.parentId;
        const parent = parentId === null ? undefined : nodes.get(parentId);
        if (parent) {
            parent.children.push(node);
        } else {
            roots.push(node);
        }
    }
    return roots;
}

/** The chain from a container up to its root, nearest ancestor first. Stops at a missing link. */
export function ancestorsOf(containerId: string, byId: ReadonlyMap<string, Container>): Container[] {
    const chain: Container[] = [];
    const seen = new Set<string>([containerId]);
    let current = byId.get(containerId)?.parentId ?? null;
    while (current !== null && !seen.has(current)) {
        const parent = byId.get(current);
        if (!parent) {
            break;
        }
        chain.push(parent);
        seen.add(parent.id);
        current = parent.parentId;
    }
    return chain;
}

/**
 * Whether moving `containerId` under `newParentId` would create a cycle. The server enforces this in
 * the same transaction as the move; the client checks it too, so a drag that cannot succeed is never
 * offered as a drop target in the first place.
 */
export function wouldCreateCycle(
    containerId: string,
    newParentId: string | null,
    byId: ReadonlyMap<string, Container>
): boolean {
    if (newParentId === null) {
        return false;
    }
    if (newParentId === containerId) {
        return true;
    }
    return ancestorsOf(newParentId, byId).some((ancestor) => ancestor.id === containerId);
}
