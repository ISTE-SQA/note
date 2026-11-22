import { logger } from "@/lib/logger";
import { userSettings } from "@/state/auth";
import { describeType } from "@/state/container-types";
import { File as FileIcon } from "@lucide/vue";
import { h, shallowRef, type Component } from "vue";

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

/** Starts loading the lucide chunk once. Rows re-render when it lands; see {@link iconsReady} to wait for it. */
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

/**
 * A glyph a plugin ships with its container type, drawn here rather than named.
 *
 * Lucide has sixteen hundred icons and no icon for somebody else's product, so a type whose identity
 * *is* a mark — a HyLiMo diagram, and whatever comes next — could only pick the nearest generic
 * shape. The manifest may instead carry the `d` attributes of an icon drawn on lucide's own grid, and
 * this renders them with lucide's own attributes so that the result sits in a row at the same weight
 * as every icon beside it.
 *
 * **Paths and not markup**, which is the whole of the security story: what a plugin supplies ends up
 * inside a `d` attribute of an element this function creates. There is no parsing of foreign markup
 * anywhere in the chain, so there is nothing for a script, a `<style>` or a `<foreignObject>` to
 * arrive in. The rest of the SVG is ours.
 *
 * Cached by the joined path data, because a `render` function is compared by identity: a fresh
 * component per call would make every row a different component and remount every icon in the tree
 * on every listing.
 */
const drawn = new Map<string, Component>();

/**
 * A component that draws a plugin's icon path data on lucide's grid, cached by the path data. See the
 * comment on `drawn` above for why only paths are accepted.
 */
export function drawIcon(paths: readonly string[]): Component {
    const key = paths.join("|");
    const existing = drawn.get(key);
    if (existing) {
        return existing;
    }
    const component: Component = {
        name: "PluginIcon",
        render() {
            return h(
                "svg",
                {
                    xmlns: "http://www.w3.org/2000/svg",
                    width: 24,
                    height: 24,
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": 2,
                    "stroke-linecap": "round",
                    "stroke-linejoin": "round",
                    // The same class lucide puts on its own, which the sidebar's `:not([class*='text-'])`
                    // rule and the export view's stroke rules are both written against.
                    class: "lucide"
                },
                paths.map((d) => h("path", { d }))
            );
        }
    };
    drawn.set(key, component);
    return component;
}

/** The set's own answer, or `undefined` — the one place the shape of a lucide export is checked. */
function lookup(name: string | null | undefined): Component | undefined {
    const candidate = name ? registry.value?.[exportName(name)] : undefined;
    return typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)
        ? (candidate as Component)
        : undefined;
}

/**
 * Whether the loaded set actually has this name, which is the question {@link resolveIcon} cannot be
 * asked: its "no" is `fallbackIcon`, and `fallbackIcon` is itself the `file` icon — so a caller that
 * compares the answer against it cannot tell an unknown name from somebody asking for `file`.
 *
 * False for every name until the chunk has landed. Callers are re-rendered when it does, because
 * `registry` is reactive.
 */
export function knownIcon(name: string | null | undefined): boolean {
    return lookup(name) !== undefined;
}

/**
 * The lucide component for a wire name, or {@link fallbackIcon} for an unknown name or before the set has
 * loaded. Use {@link knownIcon} to tell those apart.
 */
export function resolveIcon(name: string | null | undefined): Component {
    return lookup(name) ?? fallbackIcon;
}

/** As much of a container as picking its glyph depends on. A {@link Container} satisfies it. */
export interface IconSubject {
    type: string;
    icon?: string | null;
}

/**
 * Which glyph a container shows, most specific first: its own icon, then this user's override for
 * the *type*, then the type's default from its manifest.
 *
 * The middle layer is a personal preference and the outer two are not — a row's icon is shared with
 * everyone who can see the row, exactly like its title, and the descriptor belongs to the plugin.
 *
 * It is one function because a container has one glyph wherever it is drawn. The sidebar row asks
 * this, and so does the directory plugin's listing through `ui.containerIcon`: a folder somebody put
 * a `sparkles` on is that folder in the tree and in the pane, and two chains would drift apart the
 * first time a layer was added to one of them.
 */
export function containerIconName(container: IconSubject): string | null {
    return (
        container.icon ?? userSettings.value.typeIcons?.[container.type] ?? describeType(container.type)?.icon ?? null
    );
}

/**
 * {@link containerIconName}, resolved. Starts the icon set loading, so a caller needs nothing else.
 *
 * A type's own glyph is used only when nothing more specific has been asked for: an icon put on the
 * container, or this user's override for the type, both name a lucide icon and both mean somebody
 * chose it. The plugin's drawing is the default, which is exactly where a manifest's opinion belongs.
 */
/**
 * A **type's** glyph — for a menu offering to make one, rather than for a container that is one.
 *
 * The "New…" menu, the search filters and the tree's own create menu all draw a type, and all three
 * drew it by name. A type that ships a drawing has to be drawn everywhere it appears or the sidebar
 * row and the menu item that made it disagree about what it is.
 */
export function typeIcon(type: { type: string; icon: string; iconPaths?: string[] | null }): Component {
    ensureIcons();
    const override = userSettings.value.typeIcons?.[type.type];
    if (!override && type.iconPaths && type.iconPaths.length > 0) {
        return drawIcon(type.iconPaths);
    }
    return resolveIcon(override ?? type.icon);
}

/**
 * The component for {@link containerIconName}: the type's drawn glyph when nothing more specific was
 * chosen, otherwise the named lucide icon. Starts the icon set loading.
 */
export function containerIcon(container: IconSubject): Component {
    ensureIcons();
    const type = describeType(container.type);
    const paths = type?.iconPaths;
    // "Nobody has chosen anything else." A container is *stamped* with its type's icon when it is
    // created (`icon: request.icon ?? descriptor.icon` on the server), so an icon equal to the type's
    // default is not a choice — it is the default, written down. Treating it as one would mean the
    // type's own drawing never appeared on a single container, which is every container.
    const own = container.icon;
    const overridden = userSettings.value.typeIcons?.[container.type];
    if (paths && paths.length > 0 && !overridden && (!own || own === type?.icon)) {
        return drawIcon(paths);
    }
    return resolveIcon(containerIconName(container));
}
