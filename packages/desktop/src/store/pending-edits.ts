import { updateContainerRequestSchema, type Container } from "@note/protocol";

/**
 * **What this machine has changed and not yet delivered, laid over what the server says** (ADR 0042).
 *
 * A change made with no server is queued in the outbox and answered to the window at once, and until
 * the courier delivers it the server does not know it happened. So every description of that container
 * the server sends in the meantime — the catch-up a reconnection starts, a listing, a push — describes
 * it *before* the change. Written into the copy as it came, it undid the change on this machine: the
 * clearest case was a chat message sent with no server, whose "sending" state lives on its draft —
 * the reconnection's catch-up re-delivered the draft as the server had it, the conversation read a
 * draft that was not being sent, and the message vanished from the room until the courier's next
 * sweep delivered the write and the server said otherwise.
 *
 * So until it is delivered, a queued write is the truth here, whoever describes the container: a
 * `PATCH` is applied over the server's row, field by field, in the order it was made, and a queued
 * `DELETE` keeps the row out. Once the courier has delivered it the item leaves the outbox and the
 * server's next word is taken as it is — which by then includes the change.
 */

/** One queued write to a container, in the order it was made. */
export interface PendingEdit {
    method: "PATCH" | "DELETE";
    payload: unknown;
}

/** The fields a queued `PATCH` can change, as the platform's own route reads them. */
const EDITABLE = ["title", "icon", "color", "config", "sourceCreatedAt", "sourceUpdatedAt"] as const;

/**
 * `container` as this machine has it: the server's row with every undelivered write to it applied, or
 * `undefined` when a delete of it is waiting to be delivered.
 */
export function withPendingEdits(
    container: Container,
    edits: ReadonlyMap<string, readonly PendingEdit[]>
): Container | undefined {
    const queued = edits.get(container.id);
    if (!queued || queued.length === 0) {
        return container;
    }
    let result: Container = container;
    for (const edit of queued) {
        if (edit.method === "DELETE") {
            return undefined;
        }
        const patch = updateContainerRequestSchema.safeParse(edit.payload);
        if (!patch.success) {
            continue;
        }
        const changed: Partial<Container> = {};
        for (const field of EDITABLE) {
            if (patch.data[field] !== undefined) {
                (changed as Record<string, unknown>)[field] = patch.data[field];
            }
        }
        result = { ...result, ...changed };
    }
    return result;
}

/**
 * The rows of a batch as this machine has them. Rows with nothing queued are handed back as they were,
 * and a batch with nothing queued at all is handed back itself.
 */
export function batchWithPendingEdits(
    containers: readonly Container[],
    edits: ReadonlyMap<string, readonly PendingEdit[]>
): Container[] {
    if (edits.size === 0) {
        return [...containers];
    }
    return containers
        .map((container) => withPendingEdits(container, edits))
        .filter((container): container is Container => container !== undefined);
}
