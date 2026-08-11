import { badRequest } from "../http/errors.js";

/**
 * A stand-in for the plugin registry that Milestone 2 builds. Until plugins are loaded from a URL,
 * the platform ships a handful of built-in types, and the only thing the rest of the server needs to
 * know about a type is which plugin owns it and where it may be created.
 *
 * Keeping the shape of the real thing — `creatableIn`, `requiresConfiguration` — means M2 replaces
 * the implementation, not every call site.
 */
export interface ContainerTypeDescriptor {
    type: string;
    pluginId: string;
    /** Human-readable, used by the sidebar's "new…" menu. */
    label: string;
    /** Default lucide icon name. */
    icon: string;
    /**
     * Parent types this may be created in. `"*"` means anywhere the user has edit permission; an
     * empty list means it is never created through the UI (only by its plugin).
     */
    creatableIn: string[];
    /** Types that need a configuration step before they exist (mail account, wiki URL). */
    requiresConfiguration: boolean;
}

const builtIn: ContainerTypeDescriptor[] = [
    {
        type: "directory",
        pluginId: "note.core",
        label: "Directory",
        icon: "folder",
        creatableIn: ["directory"],
        requiresConfiguration: false
    }
];

const byType = new Map(builtIn.map((descriptor) => [descriptor.type, descriptor]));

export function describeType(type: string): ContainerTypeDescriptor {
    const descriptor = byType.get(type);
    if (!descriptor) {
        throw badRequest(`Unknown container type: ${type}`);
    }
    return descriptor;
}

export function knownTypes(): ContainerTypeDescriptor[] {
    return [...byType.values()];
}

/** The types the sidebar may offer under a parent of the given type. */
export function creatableIn(parentType: string): ContainerTypeDescriptor[] {
    return knownTypes().filter(
        (descriptor) => descriptor.creatableIn.includes("*") || descriptor.creatableIn.includes(parentType)
    );
}

export function assertCreatableIn(type: string, parentType: string): ContainerTypeDescriptor {
    const descriptor = describeType(type);
    if (!descriptor.creatableIn.includes("*") && !descriptor.creatableIn.includes(parentType)) {
        throw badRequest(`A ${descriptor.label} cannot be created inside a ${parentType}`);
    }
    return descriptor;
}
