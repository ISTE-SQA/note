import type { PermissionLevel } from "@note/protocol";

/** Weakest to strongest, as in the protocol package: the index in this array *is* the comparison. */
const order: readonly PermissionLevel[] = ["view", "comment", "edit", "admin"];

/**
 * `permissionAtLeast` already exists in `@note/protocol`, but importing it at runtime pulls that
 * package's zod schemas into the plugin bundle — tens of kilobytes of validator for one array index,
 * shipped to the browser on every plugin. The protocol stays a type-only dependency here and the
 * ordering, which is frozen by the wire format anyway, is repeated in one line.
 */
export function canEdit(level: PermissionLevel): boolean {
    return order.indexOf(level) >= order.indexOf("edit");
}
