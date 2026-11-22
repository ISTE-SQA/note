/**
 * What the client-side plugin registry holds: the plugins loaded in this window, the container types
 * they provide, what the server's listing declares, the failures, and the queries the shell asks of
 * them.
 *
 * The state the loader writes and everything else reads, in a module of its own so that the loader,
 * the plugin contexts and the shell's queries all reach one copy of it without reaching each other.
 */
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { ContainerTypeManifest, PluginRuntime } from "@note/protocol";
import { computed, ref, shallowReactive, shallowRef, type ComputedRef, type Ref } from "vue";

/** A container type in the index: who provides it, its implementation and its manifest entry. */
export interface RegisteredContainerType {
    type: string;
    pluginId: string;
    impl: ContainerTypeImpl;
    /**
     * The manifest entry that declared the type — absent for one the plugin merely *draws*.
     *
     * A platform type named in `renders` (ADR 0052) has no manifest entry anywhere: its containment,
     * its secrets and its CRDT schema are the platform's, and the plugin is the picture.
     */
    manifest?: ContainerTypeManifest;
}

/** Why a plugin did not come up in this window. */
export interface PluginFailure {
    pluginId: string;
    /** Display name where we have one; the id otherwise. */
    name: string;
    message: string;
}

/** A plugin whose code is running in this window; its stylesheets are in `lib/plugin-stylesheets.ts`. */
export interface LoadedPlugin {
    runtime: PluginRuntime;
    plugin: NotePlugin;
    /** Container types this plugin currently owns in the index. */
    types: string[];
    /** Torn down on unload — document leases the plugin took during `activate` and never released. */
    disposers: (() => void)[];
}

/** Where the registry's load passes have got to. */
export type PluginRegistryStatus = "idle" | "loading" | "ready" | "error";

/** Plugin id → the plugin loaded under it. */
export const loaded = shallowReactive(new Map<string, LoadedPlugin>());
/** Container type → its loaded registration; see the module comment of `state/plugins.ts`. */
export const byContainerType = shallowReactive(new Map<string, RegisteredContainerType>());
/** Plugin id → its instance settings, one ref per plugin for as long as it is loaded. */
export const settingsRefs = new Map<string, Ref<Record<string, unknown>>>();
/** Plugin id → this person's settings for it, kept like {@link settingsRefs}. */
export const userSettingsRefs = new Map<string, Ref<Record<string, unknown>>>();

/**
 * Container type → the plugin the *registry* says owns it, whether or not that plugin's code loaded.
 * Kept separately from the index above so that a container whose plugin failed can be told apart from
 * a container whose plugin was never installed. They look identical otherwise, and one of them is a
 * bug someone can fix.
 */
export const declaredBy = shallowReactive(new Map<string, { pluginId: string; name: string }>());

/**
 * Bumped whenever a plugin's code is replaced or withdrawn. `ContainerHost` watches it and remounts,
 * which is the only way to be rid of components created by a module version that is going away — the
 * browser's module map has no eviction, so the old module object lives until the tab closes.
 */
export const epochs = shallowReactive(new Map<string, number>());

/** The plugins that failed to load in this window, and the registry itself when it could not be read. */
export const failures = shallowRef<PluginFailure[]>([]);
/** The state of the last refresh; read through {@link pluginRegistryStatus}. */
export const status = ref<PluginRegistryStatus>("idle");

/** The registry as it last answered: what is installed and enabled for this person, loaded or not. */
export const registry = shallowRef<PluginRuntime[]>([]);

/** Where the last registry refresh got to. */
export const pluginRegistryStatus: ComputedRef<PluginRegistryStatus> = computed(() => status.value);
/**
 * What is installed, whether or not its code came up in this window. A plugin that failed to load is
 * still installed — `what-changed.ts` reported one as removed, and then as added when it next loaded.
 */
export const installedPlugins: ComputedRef<PluginRuntime[]> = computed(() => registry.value);

/** The loaded registration for a container type, if its plugin is running here. */
export function containerTypeFor(type: string | undefined): RegisteredContainerType | undefined {
    return type === undefined ? undefined : byContainerType.get(type);
}

/**
 * Whether a container of this type takes a container dropped into its body as an **embed** — a
 * document does. Answered from the loaded plugin, so it is `false` until the plugin is there, which
 * is the safe way round: the pane then behaves as it does for everything else.
 */
export function acceptsEmbeds(type: string | undefined): boolean {
    return containerTypeFor(type)?.impl.acceptsEmbeds === true;
}

/** What the registry claims provides a container type, even when that plugin failed to load. */
export function declaringPluginFor(type: string | undefined): { pluginId: string; name: string } | undefined {
    return type === undefined ? undefined : declaredBy.get(type);
}

/** Why a plugin did not load in this window, if it failed to. */
export function pluginFailureFor(pluginId: string | undefined): PluginFailure | undefined {
    return pluginId === undefined ? undefined : failures.value.find((failure) => failure.pluginId === pluginId);
}

/** How many times the plugin's code has been replaced or withdrawn here; see `epochs`. */
export function pluginEpoch(pluginId: string | undefined): number {
    return pluginId === undefined ? 0 : (epochs.get(pluginId) ?? 0);
}
