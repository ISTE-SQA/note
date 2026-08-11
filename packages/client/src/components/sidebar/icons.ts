import { logger } from "@/lib/logger";
import { File as FileIcon } from "@lucide/vue";
import { shallowRef, type Component } from "vue";

/**
 * Container icons arrive from the server as lucide *names* (`folder`, `house`), because the plugin
 * registry that will supply them in Milestone 2 is data, not code. Resolving a name to a component
 * therefore has to happen at runtime.
 *
 * The icon set is loaded with a dynamic import so that the ~1600 icons land in their own chunk
 * instead of the initial bundle; until it resolves, rows render the fallback. Statically importing
 * the namespace would defeat tree-shaking for the whole app.
 */

type IconExports = Record<string, unknown>;

const registry = shallowRef<IconExports | undefined>(undefined);
let pending: Promise<void> | undefined;

/** Shown for an unknown name, and for every row until the icon set has loaded. */
export const fallbackIcon: Component = FileIcon;

export function ensureIcons(): void {
    pending ??= import("@lucide/vue")
        .then((module) => {
            registry.value = module as IconExports;
        })
        .catch((error) => {
            logger.warn("could not load the icon set", error);
        });
}

/** `file-text` → `FileText`, which is how lucide names its exports. */
function exportName(name: string): string {
    return name
        .split(/[^a-zA-Z0-9]+/)
        .filter((part) => part.length > 0)
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join("");
}

export function resolveIcon(name: string | null | undefined): Component {
    if (!name) {
        return fallbackIcon;
    }
    const candidate = registry.value?.[exportName(name)];
    if (typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)) {
        return candidate as Component;
    }
    return fallbackIcon;
}
