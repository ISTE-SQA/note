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

/**
 * Starts the load if it has not started, and resolves when the set is in memory.
 *
 * Almost everything only needs {@link ensureIcons}: a row renders the fallback and re-renders when the
 * chunk lands, because `registry` is reactive. The picker is the exception — it asks what icons
 * *exist*, which is a question with no answer at all until the module is here.
 */
export function iconsReady(): Promise<void> {
    ensureIcons();
    return pending ?? Promise.resolve();
}

/** `file-text` → `FileText`, which is how lucide names its exports. */
function exportName(name: string): string {
    return name
        .split(/[^a-zA-Z0-9]+/)
        .filter((part) => part.length > 0)
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join("");
}

/** The inverse: `FileText` → `file-text`, `Building2` → `building-2`, `AArrowDown` → `a-arrow-down`. */
function wireName(exported: string): string {
    return exported
        .replace(/([A-Z])/g, "-$1")
        .replace(/([0-9]+)/g, "-$1")
        .replace(/-+/g, "-")
        .replace(/^-/, "")
        .toLowerCase();
}

/**
 * Every icon there is, as the names that go on the wire, sorted.
 *
 * Read from lucide's own `icons` map rather than from the module's exports, which also carry the
 * `Lucide`-prefixed aliases and the deprecated spellings — three names for one drawing would be three
 * tiles in the picker. Empty until {@link ensureIcons} has resolved, like everything else here.
 *
 * The names are derived rather than listed, and the derivation is checked by round-tripping through
 * {@link exportName}: a name this produces is a name {@link resolveIcon} can resolve, which is the
 * only property that matters — whether it also matches lucide's published slug is their business.
 */
export function iconNames(): string[] {
    const module = registry.value;
    const icons = module?.icons;
    if (!module || typeof icons !== "object" || icons === null) {
        return [];
    }
    return (
        Object.keys(icons)
            .map(wireName)
            // Checked against the module rather than against `resolveIcon`, whose "no" is the fallback —
            // and the fallback is itself an icon (`file`), which would drop the one name that returns it.
            .filter((name) => module[exportName(name)] !== undefined)
            .sort()
    );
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
