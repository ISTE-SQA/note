import { openContainer } from "@/components/search/navigate";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { creatableIn } from "@/state/container-types";
import { create } from "@/state/containers";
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
 */

/** The types that may be created inside a container of this type, from the cached registry. */
export function creatableTypes(parentType: string): ContainerTypeDescriptor[] {
    return creatableIn(parentType);
}

/** Creates, opens and starts renaming. Returns whether anything was created. */
export async function createInto(parentId: string, descriptor: ContainerTypeDescriptor): Promise<boolean> {
    const created = await create(parentId, descriptor.type, `New ${descriptor.label}`);
    if (!created) {
        return false;
    }
    void openContainer(created.id);
    requestRename(created.id);
    return true;
}
