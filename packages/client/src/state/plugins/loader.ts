/**
 * The plugin load pass: asking the registry, importing each plugin's entry a few at a time, activating
 * it, indexing what it provides — and tearing a plugin down again when it is replaced or withdrawn.
 *
 * The one writer of `state/plugins/registry.ts`, split from it so that what is loaded can be read
 * without pulling in the machinery that loads it.
 */
import { bootMark } from "@/lib/boot-timeline";
import { registerCapabilities, unregisterCapabilitiesOf } from "@/lib/capabilities";
import { logger } from "@/lib/logger";
// Importing the runtime module here is load-bearing, not decorative: evaluating it publishes
// `globalThis.__noteRuntime`, and this is the only module that ever calls `import()` on a plugin
// entry. The static import edge is what guarantees the global exists first (ADR 0004).
import "@/lib/plugin-runtime";
import {
    forgetPluginStylesheets,
    releaseStylesheets,
    setPluginStylesheets,
    stylesheet
} from "@/lib/plugin-stylesheets";
import { api } from "@/state/auth";
import { unregisterCommandsOf } from "@/state/commands";
import { releaseCornersOf } from "@/state/corner";
import { registerPluginViews, releasePluginViewsOf } from "@/state/plugin-views";
import { clearPluginContexts, createPluginContext } from "@/state/plugins/context";
import { loadPass } from "@/state/plugins/load-pass";
import {
    byContainerType,
    declaredBy,
    epochs,
    failures,
    loaded,
    pluginEpoch,
    registry,
    settingsRefs,
    status,
    userSettingsRefs,
    type LoadedPlugin,
    type PluginFailure
} from "@/state/plugins/registry";
import type { NotePlugin } from "@note/plugin-api";
import type { PluginRuntime } from "@note/protocol";
import { nextTick, ref, shallowRef } from "vue";
import { toast } from "vue-sonner";

/** Called once by the shell. Later calls are cheap and return the load already in progress. */
export function ensurePluginsLoaded(): Promise<void> {
    if (!loadPass.started) {
        loadPass.started = true;
        return refreshPluginRegistry().then(() => bootMark("plugins", { loaded: loaded.size }));
    }
    return loadPass.queue;
}

/** Asks the registry again and loads, reloads or unloads to match, one refresh after another. */
export function refreshPluginRegistry(): Promise<void> {
    loadPass.queue = loadPass.queue.then(runRefresh, runRefresh);
    return loadPass.queue;
}

/** Every container type a runtime declares in its manifest or says it renders, in that order. */
function typesOf(runtime: PluginRuntime): string[] {
    return [...runtime.containerTypes.map((manifest) => manifest.type), ...runtime.renders];
}

/** Rebuilds {@link declaredBy} from the registry's listing. */
function indexDeclarations(listing: readonly PluginRuntime[]): void {
    declaredBy.clear();
    for (const runtime of listing) {
        // `renders` as well as `containerTypes`: a workflow whose canvas failed to load has to be
        // able to say *which* bundle failed, and the answer is the same question.
        for (const type of typesOf(runtime)) {
            declaredBy.set(type, { pluginId: runtime.id, name: runtime.name || runtime.id });
        }
    }
}

/**
 * Hands each plugin still loaded its new runtime and settings, without remounting anything, and
 * returns the runtimes in the listing that are not loaded — the ones this pass has to import.
 */
function updateLoaded(listing: readonly PluginRuntime[]): PluginRuntime[] {
    const fresh: PluginRuntime[] = [];
    for (const runtime of listing) {
        const entry = loaded.get(runtime.id);
        if (entry) {
            // Same code, possibly new settings: `configured` must not remount anything, or editing a
            // setting would throw away whatever the user had open.
            entry.runtime = runtime;
            settingsRefs.get(runtime.id)!.value = runtime.settings;
            userSettingsRefs.get(runtime.id)!.value = runtime.userSettings;
            continue;
        }
        fresh.push(runtime);
    }
    return fresh;
}

async function runRefresh(): Promise<void> {
    loadPass.settling = true;
    // A rebuilt plugin must not keep the context built against the version before it.
    clearPluginContexts();
    if (loaded.size === 0) {
        status.value = "loading";
    }

    let listing: PluginRuntime[];
    try {
        /*
         * **Asked once** (ADR 0135). Nothing can mount until this answers, and a desktop app answers
         * it from its copy with no round trip; the socket says when it moves — `pluginChanged` for
         * everybody, `readChanged` for this person's own settings — and that is the only re-read.
         */
        listing = await api.listPluginRuntimes();
    } catch (error) {
        status.value = "error";
        logger.warn("could not load the plugin registry", error);
        failures.value = [{ pluginId: "", name: "Plugin registry", message: describe(error) }];
        return;
    }

    bootMark("registry", { plugins: listing.length });
    registry.value = listing;
    const wanted = new Map(listing.map((entry) => [entry.id, entry]));

    indexDeclarations(listing);

    for (const [id, entry] of [...loaded]) {
        const next = wanted.get(id);
        // A version bump or a new entry URL means new code; anything absent has been removed or
        // disabled. Both cases tear the instances down before the plugin is deactivated.
        if (!next || next.version !== entry.runtime.version || next.entry !== entry.runtime.entry) {
            await unload(id);
        }
    }

    const fresh = updateLoaded(listing);

    /*
     * **A few at a time, and whatever is on screen first.**
     *
     * This was a `for` loop with an `await` in it: every plugin's bundle and stylesheets were fetched
     * only once the plugin before it had finished activating. Measured on the development instance,
     * sixteen plugins were 229 asset requests in a staircase from 644 ms to about 2.8 s — and nothing
     * on the page could mount until the plugin that renders it happened to come up, because the order
     * was the server's listing order and had nothing to do with what the person was looking at.
     *
     * **Loading all of them at once is not the answer either**, and measuring said so. A browser opens
     * six connections to an origin, so sixteen plugins pulling together delayed the one that mattered:
     * a document that was fourth in the listing and ready at about 1.0 s arrived at about 2.4 s once
     * everything else was competing with it. Faster in total, slower to the thing being looked at.
     *
     * So: a small pool, and {@link prioritisePluginFor} to jump it. `ContainerHost` names the type it
     * is about to draw the moment it knows it, that plugin starts immediately, and the pool is left
     * narrow enough that there is a connection free for it to start on.
     *
     * Nothing here depended on the old order. A plugin's activation touches only its own entry, and
     * the one piece of shared state it writes — `byContainerType` — is a check and a set with no
     * `await` between them, so two plugins claiming one type still produce exactly one winner and one
     * recorded failure. Which of the two won was never defined before either: it was listing order.
     */
    /*
     * A plugin that failed last time keeps its failure while it is tried again, and loses it only when
     * the try succeeds (`load`). It used to be cleared here, before the import: for as long as the retry
     * took, the plugin had neither a registration nor a failure, and its views drew "No installed plugin
     * provides this" — a flash of a claim that was never true. While it is being tried it is pending
     * (`pluginLoadingFor`), which is what those views now draw instead.
     */
    for (const runtime of fresh) {
        queued.set(runtime.id, runtime);
    }
    noteBusy();
    const pool = Array.from({ length: Math.min(loadConcurrency, fresh.length) }, async () => {
        for (;;) {
            const next = queued.values().next();
            if (next.done) {
                return;
            }
            await startLoad(next.value);
        }
    });
    await Promise.all(pool);
    // Anything `prioritisePluginFor` started is outside the pool's chain, and the pass is not settled
    // until it is done: capabilities register as a plugin activates, and "is a calendar installed?"
    // has no honest answer while one is still coming up.
    await Promise.all(inFlight.values());

    status.value = "ready";
    loadPass.settling = false;
}

/**
 * How many plugins are imported at once.
 *
 * Deliberately well under the six connections a browser opens to one origin, so that a plugin
 * promoted by {@link prioritisePluginFor} has a connection to start on rather than queueing behind
 * the pool. The whole point of the pool is to leave that room.
 */
const loadConcurrency = 4;

/** Plugins in this pass that have not been started yet, in the order the server listed them. */
const queued = new Map<string, PluginRuntime>();

/** Plugins being imported now, so a promotion joins one rather than starting a second. */
const inFlight = new Map<string, Promise<void>>();

/** {@link queued} and {@link inFlight} together, as something a view can watch. */
const busy = shallowRef<ReadonlySet<string>>(new Set());

function noteBusy(): void {
    busy.value = new Set([...queued.keys(), ...inFlight.keys()]);
}

/**
 * Whether the plugin that draws this container type is being loaded right now — queued in this pass
 * or importing. A view waiting on it is pending, whatever happened to it last time.
 */
export function pluginLoadingFor(type: string | undefined): boolean {
    const declaring = type ? declaredBy.get(type) : undefined;
    return declaring !== undefined && busy.value.has(declaring.pluginId);
}

function startLoad(runtime: PluginRuntime): Promise<void> {
    const already = inFlight.get(runtime.id);
    if (already) {
        return already;
    }
    queued.delete(runtime.id);
    const running = load(runtime).finally(() => {
        inFlight.delete(runtime.id);
        noteBusy();
    });
    inFlight.set(runtime.id, running);
    noteBusy();
    return running;
}

/**
 * "I am about to draw this container type" — start its plugin now, ahead of whatever else is queued.
 *
 * Called by `ContainerHost` the moment it knows what it is mounting, which is the only place that
 * knows. Idempotent and cheap: a type already provided, a plugin already importing, and a type no
 * plugin declares are all nothing to do — the last of those is the ordinary "nothing provides this"
 * the host draws for itself.
 */
export function prioritisePluginFor(type: string | undefined): void {
    if (!type || byContainerType.has(type)) {
        return;
    }
    const declaring = declaredBy.get(type);
    const runtime = declaring ? queued.get(declaring.pluginId) : undefined;
    if (runtime) {
        void startLoad(runtime);
    }
}

/**
 * Indexes the container types an activated plugin implements under its id, and registers their
 * capabilities. Throws when it implements a type its manifest neither declares nor renders, or one
 * another plugin already provides; warns about a declared type it does not implement.
 */
function indexContainerTypes(runtime: PluginRuntime, plugin: NotePlugin, entry: LoadedPlugin): void {
    const declared = new Map(runtime.containerTypes.map((manifest) => [manifest.type, manifest]));
    const rendered = new Set(runtime.renders);
    for (const impl of plugin.containerTypes) {
        const manifest = declared.get(impl.type);
        if (!manifest && !rendered.has(impl.type)) {
            // The manifest is what the *server* routes container creation by, so an implementation
            // the manifest never advertised could never receive a container anyway — unless it is
            // a platform type this plugin said it draws, which the server checked at install.
            throw new Error(`it implements the container type "${impl.type}", which its manifest does not declare`);
        }
        const existing = byContainerType.get(impl.type);
        if (existing) {
            throw new Error(`the container type "${impl.type}" is already provided by ${existing.pluginId}`);
        }
        byContainerType.set(impl.type, {
            type: impl.type,
            pluginId: runtime.id,
            impl,
            ...(manifest && { manifest })
        });
        entry.types.push(impl.type);
        registerCapabilities(runtime.id, impl.type, impl.capabilities ?? []);
    }
    for (const type of typesOf(runtime)) {
        if (!entry.types.includes(type)) {
            logger.warn(`${runtime.id} names the container type "${type}" but does not implement it`);
        }
    }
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

        const userSettings = userSettingsRefs.get(runtime.id) ?? ref<Record<string, unknown>>({});
        userSettings.value = runtime.userSettings;
        userSettingsRefs.set(runtime.id, userSettings);

        const entry: LoadedPlugin = { runtime, plugin, types: [], disposers: [] };
        // In the map before `activate`, so a plugin that asks for its own settings or registers a
        // command during activation finds the platform already able to answer.
        loaded.set(runtime.id, entry);
        setPluginStylesheets(runtime.id, styles);

        // Views before `activate`, so a plugin that opens its own tab while starting up finds the
        // shell already able to draw it.
        registerPluginViews(runtime.id, plugin.views);

        await plugin.activate?.(createPluginContext(runtime.id, undefined, entry.disposers));

        // Container types are indexed only after a successful activation: a plugin that threw on the
        // way up must not be able to render, and half a plugin is worse than none.
        indexContainerTypes(runtime, plugin, entry);

        bumpEpoch(runtime.id);
        // Only now: a failure from an earlier try stands until this one has come up (`runRefresh`).
        failures.value = failures.value.filter((failure) => failure.pluginId !== runtime.id);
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
    forgetPluginStylesheets(pluginId);
    for (const type of entry.types) {
        if (byContainerType.get(type)?.pluginId === pluginId) {
            byContainerType.delete(type);
        }
    }
    unregisterCapabilitiesOf(pluginId);
    unregisterCommandsOf(pluginId);
    // Belt and braces: the disposers below release these too, and a plugin that threw on the way up
    // may have none of them registered.
    releaseCornersOf(pluginId);
    releasePluginViewsOf(pluginId);
    releaseStylesheets(entry.runtime.css);
    settingsRefs.delete(pluginId);
    userSettingsRefs.delete(pluginId);
    // Anything the plugin took during `activate` — a document lease, above all — goes back before the
    // module does, or a plugin that is being replaced keeps a subscription open until the tab closes.
    for (const disposer of entry.disposers.splice(0).reverse()) {
        try {
            disposer();
        } catch (error) {
            logger.warn(`plugin ${pluginId} threw while releasing an activation resource`, error);
        }
    }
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
