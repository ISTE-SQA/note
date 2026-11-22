import { logger } from "@/lib/logger";
import { ensureContainer } from "@/state/containers";
import { requestContainer } from "@/state/picker";
import type { ContainerPicking } from "@note/ui/schema-form";

/**
 * The shell's answer to the two questions a generated form asks about a container field
 * (`@note/ui/schema-form`): open the picker, and what is this id called.
 *
 * It is a value rather than an import inside the form because the form is also drawn inside a
 * plugin's shadow root, where neither the picker's dialog nor the sidebar's cache exists — a plugin
 * builds the same pair out of `ctx.ui.pickContainer` and `ctx.containers.get`.
 */
export const shellPicking: ContainerPicking = {
    pick: (options) => requestContainer(options),
    title: async (id) =>
        (
            await ensureContainer(id).catch((error: unknown) => {
                logger.debug(`could not look up the title of ${id}`, error);
                return undefined;
            })
        )?.title
};
