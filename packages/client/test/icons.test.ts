import type { ContainerTypeDescriptor } from "@/lib/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

/**
 * Which glyph a container shows, when its type ships one of its own.
 *
 * A plugin may hand the shell path data instead of naming a lucide icon (ADR 0085), and the whole
 * subtlety is in deciding when to use it. Every container is *stamped* with its type's icon name when
 * it is created, so "this container has an icon" is not the same sentence as "somebody chose an
 * icon for this container" — and reading it as one meant the drawing never appeared on anything.
 */

const paths = ["M8.4 3.6h7.2l3.6 8.4-3.6 8.4H8.4L4.8 12z", "M10.3 8.1h3.4l1.7 3.9-1.7 3.9h-3.4L8.6 12z"];

const typeIcons = ref<Record<string, string> | undefined>(undefined);
const listContainerTypes = vi.fn<() => Promise<ContainerTypeDescriptor[]>>();
const connectionState = ref<"closed" | "open">("closed");

vi.mock("@/state/auth", () => ({
    api: { listContainerTypes: () => listContainerTypes() },
    userSettings: {
        get value() {
            return { typeIcons: typeIcons.value };
        }
    }
}));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {}, state: connectionState } }));
vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, error: () => {}, info: () => {} } }));
// The icon set is a 1600-icon dynamic import; these tests never need a real one.
vi.mock("@lucide/vue", () => ({ File: { name: "FileIcon" }, icons: {} }));

const descriptor = (over: Partial<ContainerTypeDescriptor> = {}): ContainerTypeDescriptor =>
    ({
        type: "hylimo",
        pluginId: "dev.note.hylimo",
        label: "Diagram",
        icon: "shapes",
        iconPaths: paths,
        requiresConfiguration: false,
        configSchema: null,
        secrets: [],
        structural: false,
        searchCapture: false,
        creatableIn: ["directory"],
        contains: [],
        offered: true,
        referencable: true,
        copyable: true,
        actions: [],
        ...over
    }) as ContainerTypeDescriptor;

async function load(types: ContainerTypeDescriptor[]) {
    vi.resetModules();
    listContainerTypes.mockResolvedValue(types);
    const state = await import("@/state/container-types");
    const icons = await import("@/components/sidebar/icons");
    await state.ensureContainerTypesLoaded();
    return icons;
}

describe("a container type's own glyph", () => {
    beforeEach(() => {
        typeIcons.value = undefined;
    });
    afterEach(() => {
        vi.clearAllMocks();
    });

    it("is drawn for a container that was stamped with the type's default", async () => {
        const icons = await load([descriptor()]);
        // What `POST /api/containers` writes: `icon: request.icon ?? descriptor.icon`.
        const drawn = icons.containerIcon({ type: "hylimo", icon: "shapes" });
        expect(drawn).not.toBe(icons.fallbackIcon);
        expect((drawn as { name?: string }).name).toBe("PluginIcon");
    });

    it("is drawn for a container with no icon at all", async () => {
        const icons = await load([descriptor()]);
        expect((icons.containerIcon({ type: "hylimo", icon: null }) as { name?: string }).name).toBe("PluginIcon");
    });

    it("gives way to an icon somebody put on the container", async () => {
        const icons = await load([descriptor()]);
        expect((icons.containerIcon({ type: "hylimo", icon: "sparkles" }) as { name?: string }).name).not.toBe(
            "PluginIcon"
        );
    });

    it("gives way to this user's override for the type", async () => {
        const icons = await load([descriptor()]);
        typeIcons.value = { hylimo: "sparkles" };
        expect((icons.containerIcon({ type: "hylimo", icon: "shapes" }) as { name?: string }).name).not.toBe(
            "PluginIcon"
        );
    });

    it("is one component per drawing, so a row does not remount its icon on every render", async () => {
        const icons = await load([descriptor()]);
        expect(icons.drawIcon(paths)).toBe(icons.drawIcon([...paths]));
    });

    it("is drawn in a menu that offers the type, not only on the containers already made", async () => {
        const icons = await load([descriptor()]);
        // The "New…" menu, the tree's create menu and the search filters all draw a *type*.
        expect((icons.typeIcon(descriptor()) as { name?: string }).name).toBe("PluginIcon");
    });

    it("gives way in a menu too, when this user has overridden the type", async () => {
        const icons = await load([descriptor()]);
        typeIcons.value = { hylimo: "sparkles" };
        expect((icons.typeIcon(descriptor()) as { name?: string }).name).not.toBe("PluginIcon");
    });

    it("is not used by a type that ships none", async () => {
        const icons = await load([descriptor({ type: "document", iconPaths: null })]);
        expect((icons.containerIcon({ type: "document", icon: "file-text" }) as { name?: string }).name).not.toBe(
            "PluginIcon"
        );
    });
});
