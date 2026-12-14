import type { ContainerPlacement } from "@note/container-model";

/**
 * The two structural questions `TreeService.reconcile` asks of a peer's tree document before it
 * believes it, kept apart from the service because both are pure: one about the document, one about
 * the columns.
 *
 * A Loro movable tree cannot hold a cycle, but the placements read out of it can still describe one.
 * A container named by two nodes answers through one of them (`ContainerTree.twins`), so a peer that
 * hangs a second, parentless node for folder A at the top level and puts a node for folder B under it
 * has written "A is a root, B is under A" — while the columns say A is under B. Applied row by row,
 * that is `A.parent = B, B.parent = A`, and every walk up from either never ends (14 December review,
 * M3).
 */

/**
 * The containers whose placement climbs, parent by parent, to the document's own root.
 *
 * Every placement a reconcile writes has to be one of these. A node with no parent that is not the
 * root is something no server or peer writes — a create is always under a parent — so it and
 * everything hung beneath it describe a tree beside this one, and the columns are not moved by it.
 * A chain that names a container with no placement, or loops, is not rooted either.
 */
export function rootedPlacements(placements: readonly ContainerPlacement[], docId: string): Set<string> {
    const parentOf = new Map(placements.map((placement) => [placement.containerId, placement.parentId]));
    const verdict = new Map<string, boolean>([[docId, true]]);
    for (const { containerId } of placements) {
        const path: string[] = [];
        const onPath = new Set<string>();
        let at: string | null | undefined = containerId;
        let rooted = false;
        while (at !== null && at !== undefined) {
            const known = verdict.get(at);
            if (known !== undefined) {
                rooted = known;
                break;
            }
            if (onPath.has(at)) {
                break;
            }
            path.push(at);
            onPath.add(at);
            at = parentOf.get(at);
        }
        for (const id of path) {
            verdict.set(id, rooted);
        }
    }
    return new Set([...verdict].filter(([, rooted]) => rooted).map(([id]) => id));
}

/**
 * Whether putting `containerId` under `parentId` would make it its own ancestor, by the columns as
 * `parentOf` holds them — the in-memory form of `assertNotInOwnSubtree`, asked against the columns as
 * they stand at this step of a reconcile rather than as they stood when it began.
 *
 * A chain that loops without reaching the container also answers true: the columns are already
 * corrupt above the new parent, and hanging anything more beneath that is refused rather than reasoned
 * about.
 */
export function closesCycle(
    parentOf: (id: string) => string | null | undefined,
    containerId: string,
    parentId: string
): boolean {
    const seen = new Set<string>();
    for (let at: string | null | undefined = parentId; at !== null && at !== undefined; at = parentOf(at)) {
        if (at === containerId || seen.has(at)) {
            return true;
        }
        seen.add(at);
    }
    return false;
}
