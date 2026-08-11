import {
    createCapabilityRegistry,
    registerCapabilities,
    unregisterCapabilitiesOf,
    type ContainerContextFactory
} from "@/lib/capabilities";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
// Importing the runtime module here is load-bearing, not decorative: evaluating it publishes
// `globalThis.__noteRuntime`, and this is the only module that ever calls `import()` on a plugin
// entry. The static import edge is what guarantees the global exists first (ADR 0004).
import { pluginRuntime } from "@/lib/plugin-runtime";
import { shellEvents } from "@/lib/shell-events";
import { theme } from "@/lib/theme";
import { api } from "@/state/auth";
import { createCommandRegistry, unregisterCommandsOf } from "@/state/commands";
import { requestConfirmation } from "@/state/confirm";
import { containersById, ensureContainer, select } from "@/state/containers";
import type {
    ContainerApi,
    ContainerContext,
    ContainerTypeImpl,
    DocumentHandle,
    NotePlugin,
    PluginContext,
    PluginLogger,
    SettingsApi,
    UiApi
} from "@note/plugin-api";
import type { Container, ContainerTypeManifest, PluginRuntime, RenderMode } from "@note/protocol";
import { computed, nextTick, ref, shallowReactive, shallowRef, watch, type ComputedRef, type Ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The plugin registry, client side (Note.md §2.3, PLAN Milestone 2.4).
 *
 * It fetches `/api/plugins/runtime`, imports each plugin's proxied ESM entry, activates it once and
 * indexes what it provides. Two things about the indexing are deliberate:
 *
 * - Container types are indexed **by type, never by plugin id**. A container row stores the id of
 *   whatever plugin created it, and if rendering looked containers up that way, replacing the plugin
 *   that owns a type — or renaming it — would orphan every container it ever made. The type is the
 *   contract; the plugin is the current implementation of it.
 * - One plugin failing to load never stops another. Failures are collected, surfaced and retried on
 *   the next registry change, because a shell that refuses to start because one plugin's bundle 404s
 *   is a shell nobody can fix the plugin from.
 */

export interface RegisteredContainerType {
    type: string;
    pluginId: string;
    impl: ContainerTypeImpl;
    manifest: ContainerTypeManifest;
}

export interface PluginFailure {
    pluginId: string;
    /** Display name where we have one; the id otherwise. */
    name: string;
    message: string;
}

interface LoadedPlugin {
    runtime: PluginRuntime;
    plugin: NotePlugin;
    styles: CSSStyleSheet[];
    /** Container types this plugin currently owns in the index. */
    types: string[];
}

export type PluginRegistryStatus = "idle" | "loading" | "ready" | "error";

const loaded = shallowReactive(new Map<string, LoadedPlugin>());
const byContainerType = shallowReactive(new Map<string, RegisteredContainerType>());
const settingsRefs = new Map<string, Ref<Record<string, unknown>>>();

/**
 * Container type → the plugin the *registry* says owns it, whether or not that plugin's code loaded.
 * Kept separately from the index above so that a container whose plugin failed can be told apart from
 * a container whose plugin was never installed. They look identical otherwise, and one of them is a
 * bug someone can fix.
 */
const declaredBy = shallowReactive(new Map<string, { pluginId: string; name: string }>());

/**
 * Bumped whenever a plugin's code is replaced or withdrawn. `ContainerHost` watches it and remounts,
 * which is the only way to be rid of components created by a module version that is going away — the
 * browser's module map has no eviction, so the old module object lives until the tab closes.
 */
const epochs = shallowReactive(new Map<string, number>());

const failures = shallowRef<PluginFailure[]>([]);
const status = ref<PluginRegistryStatus>("idle");

export const pluginFailures: ComputedRef<PluginFailure[]> = computed(() => failures.value);
export const pluginRegistryStatus: ComputedRef<PluginRegistryStatus> = computed(() => status.value);
export const loadedPlugins: ComputedRef<PluginRuntime[]> = computed(() =>
    [...loaded.values()].map((entry) => entry.runtime)
);

export function containerTypeFor(type: string | undefined): RegisteredContainerType | undefined {
    return type === undefined ? undefined : byContainerType.get(type);
}

/** What the registry claims provides a container type, even when that plugin failed to load. */
export function declaringPluginFor(type: string | undefined): { pluginId: string; name: string } | undefined {
    return type === undefined ? undefined : declaredBy.get(type);
}

export function pluginFailureFor(pluginId: string | undefined): PluginFailure | undefined {
    return pluginId === undefined ? undefined : failures.value.find((failure) => failure.pluginId === pluginId);
}

export function pluginEpoch(pluginId: string | undefined): number {
    return pluginId === undefined ? 0 : (epochs.get(pluginId) ?? 0);
}

export function stylesheetsFor(pluginId: string): CSSStyleSheet[] {
    return loaded.get(pluginId)?.styles ?? [];
}

// --- loading ----------------------------------------------------------------------------------------

/** Serialises refreshes: two `pluginChanged` frames in a row must not race each other's teardown. */
let queue: Promise<void> = Promise.resolve();
let started = false;

/** Called once by the shell. Later calls are cheap and return the load already in progress. */
export function ensurePluginsLoaded(): Promise<void> {
    if (!started) {
        started = true;
        return refreshPluginRegistry();
    }
    return queue;
}

export function refreshPluginRegistry(): Promise<void> {
    queue = queue.then(runRefresh, runRefresh);
    return queue;
}

async function runRefresh(): Promise<void> {
    if (loaded.size === 0) {
        status.value = "loading";
    }

    let listing: PluginRuntime[];
    try {
        listing = await api.listPluginRuntimes();
    } catch (error) {
        status.value = "error";
        logger.warn("could not load the plugin registry", error);
        failures.value = [{ pluginId: "", name: "Plugin registry", message: describe(error) }];
        return;
    }

    const wanted = new Map(listing.map((entry) => [entry.id, entry]));

    declaredBy.clear();
    for (const runtime of listing) {
        for (const manifest of runtime.containerTypes) {
            declaredBy.set(manifest.type, { pluginId: runtime.id, name: runtime.name || runtime.id });
        }
    }

    for (const [id, entry] of [...loaded]) {
        const next = wanted.get(id);
        // A version bump or a new entry URL means new code; anything absent has been removed or
        // disabled. Both cases tear the instances down before the plugin is deactivated.
        if (!next || next.version !== entry.runtime.version || next.entry !== entry.runtime.entry) {
            await unload(id);
        }
    }

    for (const runtime of listing) {
        const entry = loaded.get(runtime.id);
        if (entry) {
            // Same code, possibly new settings: `configured` must not remount anything, or editing a
            // setting would throw away whatever the user had open.
            entry.runtime = runtime;
            settingsRefs.get(runtime.id)!.value = runtime.settings;
            continue;
        }
        failures.value = failures.value.filter((failure) => failure.pluginId !== runtime.id);
        await load(runtime);
    }

    status.value = "ready";
}

async function load(runtime: PluginRuntime): Promise<void> {
    if (!runtime.entry) {
        // Backend-only plugin (D9). Nothing to import; its container types, if any, are not rendered.
        return;
    }

    try {
        // `@vite-ignore` because the specifier is a runtime value pointing at the platform's asset
        // proxy: there is nothing for Vite to resolve at build time, and trying produces a warning
        // and a broken chunk graph.
        const module = (await import(/* @vite-ignore */ runtime.entry)) as { default?: unknown };
        const plugin = module.default;
        if (!isNotePlugin(plugin)) {
            throw new Error("its entry module's default export is not a NotePlugin");
        }
        if (plugin.id !== runtime.id) {
            throw new Error(`its bundle declares the id "${plugin.id}" but it is installed as "${runtime.id}"`);
        }

        const styles = await Promise.all(runtime.css.map(stylesheet));

        const settings = settingsRefs.get(runtime.id) ?? ref<Record<string, unknown>>({});
        settings.value = runtime.settings;
        settingsRefs.set(runtime.id, settings);

        const entry: LoadedPlugin = { runtime, plugin, styles, types: [] };
        // In the map before `activate`, so a plugin that asks for its own settings or registers a
        // command during activation finds the platform already able to answer.
        loaded.set(runtime.id, entry);

        await plugin.activate?.(createPluginContext(runtime.id));

        // Container types are indexed only after a successful activation: a plugin that threw on the
        // way up must not be able to render, and half a plugin is worse than none.
        const declared = new Map(runtime.containerTypes.map((manifest) => [manifest.type, manifest]));
        for (const impl of plugin.containerTypes) {
            const manifest = declared.get(impl.type);
            if (!manifest) {
                // The manifest is what the *server* routes container creation by, so an implementation
                // the manifest never advertised could never receive a container anyway.
                throw new Error(`it implements the container type "${impl.type}", which its manifest does not declare`);
            }
            const existing = byContainerType.get(impl.type);
            if (existing) {
                throw new Error(`the container type "${impl.type}" is already provided by ${existing.pluginId}`);
            }
            byContainerType.set(impl.type, { type: impl.type, pluginId: runtime.id, impl, manifest });
            entry.types.push(impl.type);
            registerCapabilities(runtime.id, impl.type, impl.capabilities ?? []);
        }
        for (const manifest of runtime.containerTypes) {
            if (!entry.types.includes(manifest.type)) {
                logger.warn(`${runtime.id} declares the container type "${manifest.type}" but does not implement it`);
            }
        }

        bumpEpoch(runtime.id);
        logger.info(`loaded plugin ${runtime.id}@${runtime.version}`);
    } catch (error) {
        // Undo whatever got as far as the index, so a half-loaded plugin cannot render.
        await unload(runtime.id, { silent: true });
        recordFailure(runtime, describe(error));
    }
}

async function unload(pluginId: string, options: { silent?: boolean } = {}): Promise<void> {
    const entry = loaded.get(pluginId);
    if (!entry) {
        return;
    }
    loaded.delete(pluginId);
    for (const type of entry.types) {
        if (byContainerType.get(type)?.pluginId === pluginId) {
            byContainerType.delete(type);
        }
    }
    unregisterCapabilitiesOf(pluginId);
    unregisterCommandsOf(pluginId);
    for (const url of entry.runtime.css) {
        sheets.delete(url);
    }
    settingsRefs.delete(pluginId);
    bumpEpoch(pluginId);

    // Let `ContainerHost` see the epoch change and unmount first: `deactivate` is documented as the
    // point where a plugin releases timers and sockets, and it must not run while its own components
    // are still on screen using them.
    await nextTick();

    try {
        await entry.plugin.deactivate?.();
    } catch (error) {
        logger.warn(`plugin ${pluginId} failed to deactivate`, error);
    }
    if (!options.silent) {
        logger.info(`unloaded plugin ${pluginId}`);
    }
}

function bumpEpoch(pluginId: string): void {
    epochs.set(pluginId, pluginEpoch(pluginId) + 1);
}

function recordFailure(runtime: PluginRuntime, message: string): void {
    const failure: PluginFailure = { pluginId: runtime.id, name: runtime.name || runtime.id, message };
    failures.value = [...failures.value.filter((entry) => entry.pluginId !== runtime.id), failure];
    logger.error(`plugin ${runtime.id} could not be loaded: ${message}`);
    toast.error(`${failure.name} could not be loaded`, { description: message });
}

function isNotePlugin(value: unknown): value is NotePlugin {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as NotePlugin).id === "string" &&
        Array.isArray((value as NotePlugin).containerTypes)
    );
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// --- stylesheets ------------------------------------------------------------------------------------

/**
 * url → sheet, fetched once per plugin version. The URLs are content-hashed, so an upgrade produces a
 * new key and the old sheet falls out of the map when its plugin is unloaded.
 *
 * Constructed stylesheets rather than `<style>` tags or a `<link>`: a constructed sheet is CSSOM, so
 * it is not subject to `style-src`, one object serves every shadow root that adopts it, and there is
 * no element inside the plugin's tree for the plugin to delete or rewrite.
 */
const sheets = new Map<string, Promise<CSSStyleSheet>>();

function stylesheet(url: string): Promise<CSSStyleSheet> {
    const existing = sheets.get(url);
    if (existing) {
        return existing;
    }
    const pending = (async () => {
        // The asset proxy is deliberately unauthenticated — `import()` cannot carry a bearer header,
        // so CSS is fetched the same way for consistency rather than being the one authenticated
        // asset request.
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`its stylesheet ${url} returned ${response.status}`);
        }
        const sheet = new CSSStyleSheet();
        // `replaceSync` drops `@import` rules. Plugin builds emit a single flat stylesheet
        // (`cssCodeSplit: false` in `scripts/vite-note-plugin.mjs`), so there is nothing to drop.
        sheet.replaceSync(await response.text());
        return sheet;
    })();
    sheets.set(url, pending);
    return pending;
}

// --- the platform surface ---------------------------------------------------------------------------

const containerApi: ContainerApi = {
    get: (id) => api.getContainer(id),
    children: (id, options) => api.listChildren(id, options ?? {}),
    create: (request) => api.createContainer(request),
    update: (id, patch) => api.updateContainer(id, patch),
    move: (id, request) => api.moveContainer(id, request),
    remove: (id) => api.deleteContainer(id),
    onChanged(listener) {
        return connection.on((message) => {
            if (message.channel === "system" && message.type === "containerChanged") {
                listener({
                    containerId: message.containerId,
                    parentId: message.parentId,
                    change: message.change
                });
            }
        });
    }
};

const ui: UiApi = {
    toast(message, options) {
        const detail = options?.description ? { description: options.description } : undefined;
        switch (options?.kind) {
            case "success":
                toast.success(message, detail);
                break;
            case "warning":
                toast.warning(message, detail);
                break;
            case "error":
                toast.error(message, detail);
                break;
            default:
                toast.info(message, detail);
        }
    },
    confirm: (question, options) => requestConfirmation(question, options),
    open(containerId) {
        // A tab today is the selection; Milestone 5 turns this into "open in the focused pane".
        select(containerId);
    }
};

function createPluginLogger(pluginId: string): PluginLogger {
    const prefix = `[${pluginId}]`;
    return {
        debug: (message, data) => logger.debug(prefix, message, data),
        info: (message, data) => logger.info(prefix, message, data),
        warn: (message, data) => logger.warn(prefix, message, data),
        error: (message, data) => logger.error(prefix, message, data)
    };
}

function createSettingsApi(pluginId: string): SettingsApi {
    return {
        get values(): Ref<Record<string, unknown>> {
            const existing = settingsRefs.get(pluginId);
            if (existing) {
                return existing;
            }
            const created = ref<Record<string, unknown>>({});
            settingsRefs.set(pluginId, created);
            return created;
        },
        async set(values: Record<string, unknown>): Promise<void> {
            const updated = await api.updatePlugin(pluginId, { settings: values });
            const target = settingsRefs.get(pluginId);
            if (target) {
                target.value = updated.settings;
            }
        }
    };
}

/**
 * Client-side CRDT documents land with the editor in Milestone 3. Until then this rejects rather than
 * returning a handle whose writes go nowhere: a plugin that cannot open a document can say so, while
 * a plugin whose edits are silently discarded loses a user's work and looks fine doing it.
 */
function openDocument(containerId: string): Promise<DocumentHandle> {
    return Promise.reject(
        new Error(
            `Cannot open the CRDT document of ${containerId}: the client's document layer arrives with ` +
                `the editor in Milestone 3. The server has been a full Loro peer since Milestone 1, so ` +
                `nothing is lost — there is simply no handle to hand out yet.`
        )
    );
}

function createPluginContext(pluginId: string, containerId?: string): PluginContext {
    return {
        pluginId,
        platform: {
            version: pluginRuntime.version,
            theme,
            locale: navigator.language
        },
        containers: containerApi,
        capabilities: createCapabilityRegistry({ pluginId, containerId }, openContainerContext),
        commands: createCommandRegistry(pluginId),
        settings: createSettingsApi(pluginId),
        ui,
        events: shellEvents,
        log: createPluginLogger(pluginId),
        document: openDocument
    };
}

export interface ContainerContextOptions {
    pluginId: string;
    containerId: string;
    mode: RenderMode;
    root: ShadowRoot;
}

/**
 * Builds the context one rendered instance sees. The caller owns `dispose`: it runs the plugin's
 * `onDispose` callbacks and stops the watcher that keeps `container` live, so an instance that is
 * unmounted leaves nothing behind.
 */
export function createContainerContext(options: ContainerContextOptions): {
    ctx: ContainerContext;
    dispose: () => void;
} {
    const initial = containersById.get(options.containerId);
    if (!initial) {
        throw new Error(`Container ${options.containerId} is not loaded`);
    }

    // A shallow ref fed by a watcher rather than a computed over the cache: the cache drops a
    // container the moment it becomes unreadable, and a plugin mid-teardown must still see the last
    // good row rather than crash on `undefined` while its own dispose hooks run.
    const container = shallowRef<Container>(initial);
    const stopWatching = watch(
        () => containersById.get(options.containerId),
        (value) => {
            if (value) {
                container.value = value;
            }
        }
    );

    const disposers: (() => void)[] = [stopWatching];

    const ctx: ContainerContext = {
        ...createPluginContext(options.pluginId, options.containerId),
        containerId: options.containerId,
        container,
        permission: computed(() => container.value.permission),
        mode: options.mode,
        root: options.root,
        onDispose(fn: () => void) {
            disposers.push(fn);
        }
    };

    return {
        ctx,
        dispose() {
            // Reverse order, and each one isolated: a plugin's broken teardown must not strand the
            // platform's own watcher.
            for (const disposer of disposers.splice(0).reverse()) {
                try {
                    disposer();
                } catch (error) {
                    logger.warn(`plugin ${options.pluginId} threw while disposing`, error);
                }
            }
        }
    };
}

/**
 * The headless variant, used by capability calls: no shadow root is on screen, so one is created
 * detached. `ContainerContext.root` is documented as "the shadow root this instance is mounted in",
 * and for a call that renders nothing the honest answer is a root that is measurably empty rather
 * than a lie about somebody else's tree.
 */
const openContainerContext: ContainerContextFactory = async ({ pluginId, containerId }) => {
    await ensureContainer(containerId);
    return createContainerContext({
        pluginId,
        containerId,
        mode: "embed",
        root: document.createElement("div").attachShadow({ mode: "open" })
    });
};

// --- registry changes -------------------------------------------------------------------------------

connection.on((message) => {
    if (message.channel !== "system" || message.type !== "pluginChanged") {
        return;
    }
    logger.info(`plugin registry changed: ${message.pluginId} ${message.change}`);
    void refreshPluginRegistry();
});

/**
 * A reconnect means every `pluginChanged` frame in between was missed. Refetching is cheap — nothing
 * is reloaded unless a version actually moved.
 */
watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open" && started) {
        void refreshPluginRegistry();
    }
});
