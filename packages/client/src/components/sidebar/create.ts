import { openContainer } from "@/components/search/navigate";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { create } from "@/state/containers";
import { toast } from "vue-sonner";
import { requestRename } from "./state";

/**
 * Making a container from the sidebar, shared by the two places that offer it: a row's context menu,
 * and the tree's own "New…" — which creates at the top level, inside the private root nobody sees.
 *
 * Both need the same three steps in the same order, and the order is the point: create, open it as a
 * *permanent* tab (something just made is something meant to be worked in, not glanced at), then ask
 * the new row to start renaming itself. The rename is a request rather than a call because the row
 * that will host the input does not exist yet — it appears when the listing refreshes.
 */

/**
 * The types that may be created inside a container of this type, as the registry answers it.
 * Failures are reported and become an empty list: an empty "New…" menu is a legible outcome, an
 * exception thrown out of a menu that is opening is not.
 */
export async function creatableTypes(parentType: string): Promise<ContainerTypeDescriptor[]> {
    try {
        return await api.listContainerTypes(parentType);
    } catch (error) {
        logger.warn("could not list container types", error);
        toast.error("Could not load the list of container types");
        return [];
    }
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
