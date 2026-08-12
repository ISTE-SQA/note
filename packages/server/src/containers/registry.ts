import { eq } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { plugins } from "../db/schema.js";
import { badRequest } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { manifestOf } from "../plugins/registry.js";

/**
 * What container types exist, and where each may be created (Note.md §2.3).
 *
 * The set is assembled from the installed, enabled plugins plus a small built-in floor, and resolution
 * is **by type, never by plugin id**. A container records the plugin that created it for provenance,
 * but the type is what decides how it behaves — otherwise moving a type between plugins, or shipping a
 * replacement for one, would need a data migration.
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
    /**
     * Pure structure: a container of containers with no view of its own. The shell expands these
     * instead of opening them. Declared per type in the manifest — see `containerTypeManifestSchema`.
     */
    structural: boolean;
}

/**
 * The floor: the types the **platform itself** provides, which are therefore present on a fresh
 * instance with no plugins installed at all.
 *
 * There are two, and they are here for different reasons. A `directory` is what the tree is made of —
 * the seed script creates one before any plugin exists. A `chat` is the AI agent (§8), which the spec
 * makes a core platform feature rather than a plugin: its content is a message tree the server owns,
 * its tools are the platform's own API, and a plugin could not be given the one thing it would need
 * (the user's whole ACL) without breaking the rule that no plugin ever gets it.
 */
const builtIn: ContainerTypeDescriptor[] = [
    {
        type: "directory",
        pluginId: "note.core",
        label: "Directory",
        icon: "folder",
        creatableIn: ["directory"],
        requiresConfiguration: false,
        structural: true
    },
    {
        type: "chat",
        pluginId: "note.core",
        label: "Chat",
        icon: "bot",
        creatableIn: ["directory"],
        requiresConfiguration: false,
        structural: false
    }
];

export class ContainerTypeRegistry {
    /**
     * Read on nearly every container write, so it is cached rather than queried each time, and
     * invalidated by the plugin registry on any change. There is no TTL: a stale cache here would let
     * a disabled plugin keep accepting new containers.
     */
    private cache: Map<string, ContainerTypeDescriptor> | undefined;

    constructor(
        private readonly db: Database,
        private readonly log: Logger
    ) {}

    invalidate(): void {
        this.cache = undefined;
    }

    /**
     * Loads the map if it is cold. Callers that are about to run inside a transaction warm it first,
     * so the transaction never waits on a second connection from the same pool.
     */
    async ready(): Promise<Map<string, ContainerTypeDescriptor>> {
        if (this.cache) {
            return this.cache;
        }

        const map = new Map(builtIn.map((descriptor) => [descriptor.type, descriptor]));
        const rows = await this.db
            .select()
            .from(plugins)
            .where(eq(plugins.enabled, true))
            .orderBy(plugins.createdAt, plugins.id);

        for (const row of rows) {
            for (const declared of manifestOf(row).containerTypes) {
                const existing = map.get(declared.type);
                if (existing && existing.pluginId !== "note.core") {
                    // Two plugins claiming one type is a packaging mistake. The one installed first
                    // keeps it, so the answer does not change under whoever happens to reinstall.
                    this.log.warn(
                        { type: declared.type, owner: existing.pluginId, other: row.id },
                        "two plugins declare the same container type; ignoring the later one"
                    );
                    continue;
                }
                // A plugin beats the built-in floor: shipping a real `directory` implementation is a
                // supported thing to do, and it must not have to fight the fallback.
                map.set(declared.type, {
                    type: declared.type,
                    pluginId: row.id,
                    label: declared.name,
                    icon: declared.icon,
                    creatableIn: declared.creatableIn,
                    requiresConfiguration: declared.requiresConfiguration,
                    structural: declared.structural
                });
            }
        }

        this.cache = map;
        return map;
    }

    async describeType(type: string): Promise<ContainerTypeDescriptor> {
        const descriptor = (await this.ready()).get(type);
        if (!descriptor) {
            throw badRequest(`Unknown container type: ${type}`);
        }
        return descriptor;
    }

    async knownTypes(): Promise<ContainerTypeDescriptor[]> {
        return [...(await this.ready()).values()];
    }

    /** The types the sidebar may offer under a parent of the given type. */
    async creatableIn(parentType: string): Promise<ContainerTypeDescriptor[]> {
        return (await this.knownTypes()).filter(
            (descriptor) => descriptor.creatableIn.includes("*") || descriptor.creatableIn.includes(parentType)
        );
    }

    async assertCreatableIn(type: string, parentType: string): Promise<ContainerTypeDescriptor> {
        const descriptor = await this.describeType(type);
        if (!descriptor.creatableIn.includes("*") && !descriptor.creatableIn.includes(parentType)) {
            throw badRequest(`A ${descriptor.label} cannot be created inside a ${parentType}`);
        }
        return descriptor;
    }
}
