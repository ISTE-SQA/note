import { openContainer } from "@/components/search/navigate";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { api } from "@/state/auth";
import { requestConfiguration } from "@/state/configure";
import { creatableIn, describeType } from "@/state/container-types";
import { create } from "@/state/containers";
import type { Container } from "@note/protocol";
import { requestRename } from "./state";

/**
 * Making a container from the sidebar, shared by the two places that offer it: a row's context menu,
 * and the empty space below the tree, which is the inside of the private root nobody sees.
 *
 * Both need the same three steps in the same order, and the order is the point: create, open it as a
 * *permanent* tab (something just made is something meant to be worked in, not glanced at), then ask
 * the new row to start renaming itself. The rename is a request rather than a call because the row
 * that will host the input does not exist yet — it appears when the listing refreshes. A structural
 * type has no tab to open; `openContainer` knows that and reveals it in the tree instead, so the
 * sequence here is the same either way.
 *
 * Opened `exact` (ADR 0087). Something just made in a place **is** that thing; a container created
 * inside a subtree that captures would otherwise open the application above it and be handed itself.
 */

/** The types that may be created inside a container of this type, from the cached registry. */
export function creatableTypes(parentType: string): ContainerTypeDescriptor[] {
    return creatableIn(parentType);
}

/**
 * Creates, opens and starts renaming. Returns whether anything was created.
 *
 * A type that {@link ContainerTypeDescriptor.requiresConfiguration} takes the other road: it is asked
 * for its answers first (ADR 0010), and the rename is skipped because the dialog already asked for a
 * name. Everything after that is the same, which is why the two share this function rather than the
 * caller choosing between them — a mail account is opened and revealed exactly like a directory.
 */
export async function createInto(parentId: string, descriptor: ContainerTypeDescriptor): Promise<boolean> {
    if (descriptor.requiresConfiguration) {
        const configured = await requestConfiguration({ descriptor, parentId });
        if (configured) {
            void openContainer(configured, { exact: true });
        }
        return false;
    }

    const created = await create(parentId, descriptor.type, `New ${descriptor.label}`);
    if (!created) {
        return false;
    }
    void openContainer(created.id, { exact: true });
    requestRename(created.id);
    return true;
}

/**
 * Reopens the dialog for a container that already exists — "Configure…" in its context menu.
 *
 * The stored credentials are asked for by *name* only, which is all any browser may know: the fields
 * come up blank and say "Unchanged", and leaving them that way keeps what is stored.
 */
export async function configureExisting(container: Container): Promise<void> {
    const descriptor = describeType(container.type);
    if (!descriptor) {
        return;
    }
    let secretNames: string[] = [];
    try {
        secretNames = await api.containerSecretNames(container.id);
    } catch {
        // Not fatal: the dialog then treats every secret as unset, so the fields are required and the
        // user retypes them. Worse than knowing, better than refusing to open.
    }
    await requestConfiguration({
        descriptor,
        existing: {
            id: container.id,
            title: container.title,
            config: container.config ?? {},
            secretNames
        }
    });
}
