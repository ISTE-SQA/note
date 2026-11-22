import { bootMark } from "@/lib/boot-timeline";
import {
    createCapabilityRegistry,
    registerCapabilities,
    unregisterCapabilitiesOf,
    type ContainerContextFactory
} from "@/lib/capabilities";
import { blobContentUrl, blobSource, fetchBlobBytes, getBlob, setBlobSafety, uploadBlob } from "@/lib/blobs";
import { catchUpNudges, contentNudges } from "@/lib/catch-up-nudges";
import { connection } from "@/lib/connection";
import { sharedRead } from "@/lib/shared-read";
import type { Blob as BlobRecord, ClientMessage } from "@note/protocol";
import { documents } from "@/lib/document";
import { logger } from "@/lib/logger";
// Importing the runtime module here is load-bearing, not decorative: evaluating it publishes
// `globalThis.__noteRuntime`, and this is the only module that ever calls `import()` on a plugin
// entry. The static import edge is what guarantees the global exists first (ADR 0004).
import { pluginRuntime } from "@/lib/plugin-runtime";
import { shellEvents } from "@/lib/shell-events";
import { formattingLocale } from "@/lib/system-clock";
import { theme } from "@/lib/theme";
import { api, currentUser, updateUserSettings, userSettings } from "@/state/auth";
import { createCommandRegistry, unregisterCommandsOf } from "@/state/commands";
import { registerCorner, releaseCornersOf } from "@/state/corner";
import { activeDrag, endDrag } from "@/state/drag";
import { openContainerIds, presentInTab } from "@/state/layout";
import { pushViewStep } from "@/state/tab-history";
import { createViewApi, registerPluginViews, releasePluginViewsOf } from "@/state/plugin-views";
import EmbeddedContainer from "@/components/plugin/EmbeddedContainer.vue";
import { containerIcon, ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { requestConfirmation } from "@/state/confirm";
import { isDerived } from "@/state/container-types";
import { openContainer } from "@/components/search/navigate";
import {
    containersById,
    dropContainer,
    ensureContainer,
    containerAvailable,
    findContainer,
    findContainers,
    listChildrenPage,
    placeWritten
} from "@/state/containers";
import { requestIcon } from "@/state/icon-picker";
import { previewImages } from "@/state/lightbox";
import { reachability } from "@/state/reachability";
import { requestContainer } from "@/state/picker";
import { reserveSpace } from "@/state/reserved";
import { attachTooltip } from "@/state/tooltip";
import { detachedViewScope, nestedViewKey, viewScope } from "@/state/view-state";
import type {
    BlobApi,
    CapabilityRegistry,
    ContainerApi,
    CoreApi,
    PlatformChannel,
    ContainerContext,
    ContainerTypeImpl,
    DocumentHandle,
    ExportApi,
    LinkHandler,
    NotePlugin,
    PluginContext,
    PluginLogger,
    SettingsApi,
    SharedContent,
    ShareResult,
    UiApi
} from "@note/plugin-api";
import { DEFAULT_EXPORT_MIME_TYPE, defaultExportOffers } from "@note/protocol";
import type { Container, ContainerTypeManifest, PluginRuntime, RenderMode } from "@note/protocol";
import {
    computed,
    createApp,
    h,
    nextTick,
    ref,
    shallowReactive,
    shallowRef,
    watch,
    type ComputedRef,
    type Ref
} from "vue";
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
    /**
     * The manifest entry that declared the type — absent for one the plugin merely *draws*.
     *
     * A platform type named in `renders` (ADR 0052) has no manifest entry anywhere: its containment,
     * its secrets and its CRDT schema are the platform's, and the plugin is the picture.
     */
    manifest?: ContainerTypeManifest;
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
    /** Torn down on unload — document leases the plugin took during `activate` and never released. */
    disposers: (() => void)[];
}

export type PluginRegistryStatus = "idle" | "loading" | "ready" | "error";

const loaded = shallowReactive(new Map<string, LoadedPlugin>());
const byContainerType = shallowReactive(new Map<string, RegisteredContainerType>());
const settingsRefs = new Map<string, Ref<Record<string, unknown>>>();
const userSettingsRefs = new Map<string, Ref<Record<string, unknown>>>();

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

/** The registry as it last answered: what is installed and enabled for this person, loaded or not. */
const registry = shallowRef<PluginRuntime[]>([]);

/** Where the last registry refresh got to. */
export const pluginRegistryStatus: ComputedRef<PluginRegistryStatus> = computed(() => status.value);
/** The plugins whose code is running in this window. */
export const loadedPlugins: ComputedRef<PluginRuntime[]> = computed(() =>
    [...loaded.values()].map((entry) => entry.runtime)
);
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

/** The stylesheets a loaded plugin adopts into its shadow roots. */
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
        return refreshPluginRegistry().then(() => bootMark("plugins", { loaded: loaded.size }));
    }
    return queue;
}

/** Asks the registry again and loads, reloads or unloads to match, one refresh after another. */
export function refreshPluginRegistry(): Promise<void> {
    queue = queue.then(runRefresh, runRefresh);
    return queue;
}

/**
 * True while a refresh pass is importing and activating plugins.
 *
 * Read by {@link whenPluginsSettled}, which must not be awaited from inside the pass: a plugin asking
 * the platform something during its own `activate` would be waiting for a pass that is waiting for it.
 */
let settling = false;

/**
 * Resolves when the current load pass has finished — or immediately, when one is not running or when
 * the caller *is* the load pass.
 *
 * It exists because "is a calendar installed?" has no honest answer while the plugins are still being
 * imported. Capabilities are registered as each plugin activates, one after another, so a plugin that
 * asks at first paint gets `undefined` for a provider that is three imports away from existing — and
 * a chat message that carried an invitation drew a file called `invite.ics` rather than the event,
 * for exactly as long as the calendar took to load and never again after a reload. A question asked
 * during startup deserves the answer startup is about to have.
 */
export async function whenPluginsSettled(): Promise<void> {
    if (!settling) {
        return;
    }
    // Bounded, and the bound is the whole subtlety: a plugin that asked this *during its own
    // activation* would be waiting for a pass that is waiting for it. Nothing does that today, and a
    // deadlock is not a thing to leave lying around for whoever does it first — so a caller that has
    // somehow got itself inside the pass waits a few seconds and is told what is known so far, which
    // is exactly the behaviour this function was written to improve on.
    await Promise.race([queue.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4000))]);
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
    settling = true;
    // A rebuilt plugin must not keep the context built against the version before it.
    listContexts.clear();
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
    settling = false;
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

        const entry: LoadedPlugin = { runtime, plugin, styles, types: [], disposers: [] };
        // In the map before `activate`, so a plugin that asks for its own settings or registers a
        // command during activation finds the platform already able to answer.
        loaded.set(runtime.id, entry);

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
    for (const url of entry.runtime.css) {
        sheets.delete(url);
    }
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
    // A sheet that could not be fetched is not kept: the plugin that asked is unloaded without ever
    // having been loaded, which is not a path that clears it, so every retry was failed by this map
    // without a request until the page was reloaded.
    pending.catch(() => {
        if (sheets.get(url) === pending) {
            sheets.delete(url);
        }
    });
    return pending;
}

// --- the platform surface ---------------------------------------------------------------------------

const containerApi: ContainerApi = {
    /**
     * Deleted is **gone**, for a plugin as for everything else.
     *
     * The server keeps a soft-deleted row readable on purpose (restore, exports that outlive what they
     * exported, `state/containers.ts`), which is right for the shell's own trash and wrong as an answer
     * to a plugin asking "does this container exist?". The calendar answered "yes, that invitation is
     * this event of yours" for an event somebody had deleted, and the message drew a broken box.
     */
    /*
     * **Out of the shell's own store, and only then off the wire** (ADR 0135, 0103).
     *
     * This object is handed to every plugin by reference, so where it reads from is the transport for
     * all of them at once — and it was a round trip *per call*, with no cache anywhere, while the
     * shell beside it already held the row and was being kept current by the push. A calendar drawing
     * thirty entries asked thirty times for containers the window had in memory.
     *
     * `ensureContainer` is the shell's own reader and carries the rule with it: a soft-deleted row is
     * readable on purpose and is not a container anybody may be handed, so it throws rather than
     * returning one. That check used to be duplicated here and is now where it belongs.
     */
    get: (id) => ensureContainer(id),
    /**
     * Listings stay a request, deliberately (ADR 0135).
     *
     * A level is ordered by the platform's collation and paged by a keyset cursor on it, and answering
     * this from memory would mean another implementation of that order next to the server's SQL. The
     * rows a page carries are cached, so a later lookup by id finds them.
     */
    children: (id, options) => listChildrenPage(id, options ?? {}),
    /**
     * **One read each, answered by whoever holds the text** (ADR 0135) — a desktop window's copy when
     * it holds every document asked about, the server otherwise.
     *
     * A document that changes afterwards is announced once it settles, and reaches a plugin as an
     * `onChanged` with `change: "content"`: that is the moment to read again, rather than a second
     * read behind every answer or a timer. The same question asked twice at once is one request.
     */
    content: (id) =>
        sharedRead(
            `content:${id}`,
            async () => (await api.readContent(id)).text,
            (text) => text
        ),
    contents: (ids) =>
        sharedRead(
            `contents:${[...ids].join(",")}`,
            async () => (await api.readContents(ids)).texts,
            (texts) => new Map(texts)
        ),
    /**
     * The same store first, then **one** batch for whatever is left.
     *
     * The store lookup happens for the whole set before anything is fetched, deliberately: asking per
     * id — even through a helper that reads the cache first — turns a set of thirty into thirty
     * requests the moment the cache is cold, which is the shape this method exists to avoid (ADR
     * 0059). A set is also allowed to come back short: the batch route answers with what the caller
     * may read, so "not yours" is an id missing from the map rather than an error.
     */
    // Soft-deleted rows are left out, the same rule `ensureContainer` keeps, applied to the set.
    many: (ids) => findContainers(ids),
    /**
     * **The four writes put their answer into the store**, rather than leaving it to the socket.
     *
     * Each of these answers with the authoritative row, and the shell's own equivalents have always
     * placed it (`state/containers.ts`, `placeWritten`). `/table` in a document is the case that found
     * the gap: the embed it writes in the same keystroke asks about the container before the frame
     * lands, and must find it.
     *
     * `remove` is the same bargain from the other side: the row is gone for this window the moment
     * the platform says so, exactly as the shell's own delete does it.
     */
    async create(request) {
        const created = await api.createContainer(request);
        placeWritten(created);
        return created;
    },
    async update(id, patch) {
        const updated = await api.updateContainer(id, patch);
        placeWritten(updated);
        return updated;
    },
    async move(id, request) {
        const previousParentId = containersById.get(id)?.parentId ?? null;
        const moved = await api.moveContainer(id, request);
        placeWritten(moved, previousParentId);
        return moved;
    },
    async remove(id) {
        await api.deleteContainer(id);
        dropContainer(id);
    },
    /**
     * Fails **closed**. A network error, a container the platform cannot find, a plugin asking about
     * something it may not read: none of those are permission to mount a possible loop. The caller
     * leaves a link instead, which is a slightly smaller thing than what was asked for rather than a
     * document that hangs the tab.
     */
    async canEmbed(containerId, targetId) {
        try {
            return await api.canEmbed(containerId, targetId);
        } catch (error) {
            logger.warn("could not check whether an embed would recurse", containerId, targetId, error);
            return false;
        }
    },
    async search(query, options) {
        const response = await api.search({
            q: query,
            ...(options?.types && { type: options.types }),
            limit: options?.limit ?? 10
        });
        return response.hits.map((hit) => ({ id: hit.containerId, type: hit.type, title: hit.title }));
    },
    /**
     * The other search door (ADR 0062), handed to the plugin as-is.
     *
     * No re-shaping here on purpose: an upstream hit is not a container and must not be made to look
     * like one on the way through. `search` above flattens the index's answer into `FoundContainer`
     * because there every hit *is* a container; here half of them are not, and the half that are say
     * so by carrying a `containerId`.
     */
    async searchUpstream(containerId, query, options) {
        return api.searchUpstream(containerId, { q: query, limit: options?.limit ?? 20 }, options?.signal);
    },
    async mirror(containerId, locator, upstreamId) {
        const answer = await api.mirrorUpstream(containerId, { locator, ...(upstreamId && { upstreamId }) });
        return answer.containerId;
    },
    /**
     * **Still the nudge, on purpose** (ADR 0103).
     *
     * The shell itself stopped listening for `containerChanged` when the server started pushing rows:
     * a nudge says only that *something* changed, so the only thing to do with one is ask what, and
     * the row makes that unnecessary. This one stays because it is a **published contract**. Its
     * shape — an id, a parent and a word for the kind of change — is what plugins are written
     * against, and the word is the part the push does not carry: a row says what a container is now,
     * not whether it was created, moved or restored to get there.
     *
     * The server sends both, so nothing here is stale — and it sends them **in that order**, the row
     * first (ADR 0103). That matters here and nowhere else in the shell: the listener below is the
     * one consumer of the nudge that is left, and what it wakes is a plugin that answers by reading
     * the copy `state/containers.ts` fills from those very rows. `applyPushed` is synchronous and
     * this listener is on the same `connection.on` fan-out, so a row that arrived first has been
     * applied by the time this runs. When a plugin API version comes along that can carry the row,
     * this is where it changes.
     */
    onChanged(listener) {
        return connection.on((message) => {
            if (message.channel === "system" && message.type === "containerChanged") {
                listener({
                    containerId: message.containerId,
                    parentId: message.parentId,
                    change: message.change
                });
            } else if (message.channel === "sync" && message.type === "containers") {
                // What changed while the desktop app's socket was down, which comes as rows alone —
                // and every document whose text changed, live or caught up (ADR 0135).
                for (const nudge of [
                    ...catchUpNudges(message),
                    ...contentNudges(message, (id) => containersById.get(id)?.parentId ?? null)
                ]) {
                    listener(nudge);
                }
            }
        });
    }
};

/**
 * Bytes in object storage, as a plugin sees them (ADR 0005). Every call names the container the blob
 * is reached through, and no S3 credential is reachable from any of them.
 *
 * `bytes` is the one with no counterpart a plugin could write itself: the access token lives in this
 * module's `api` and never crosses the plugin boundary, so a PDF renderer that has to *parse* a file
 * borrows the shell's credentials for one fetch. Everything a browser fetches on its own goes to
 * `contentUrl` and is authenticated by the media cookie instead.
 */
const blobApi: BlobApi = {
    upload: (containerId, file, options) => uploadBlob(api, file, { ...options, containerId }),
    list: (containerId) => api.listContainerBlobs<BlobRecord[]>(containerId),
    get: (blobId, containerId) => getBlob(api, blobId, containerId),
    contentUrl: (blobId, containerId, options) => blobContentUrl(blobId, containerId, options),
    bytes: (blobId, containerId, options) => fetchBlobBytes(api, blobId, containerId, options),
    exportedFrom: (blobId, containerId) => blobSource(api, blobId, containerId),
    /**
     * Announced as well as performed. Nothing on the sync channel carries a blob's safety flag — it
     * belongs to the bytes, not to a container — so every view that has already fetched the row is
     * holding a stale answer the instant this returns, and there is usually more than one of them on
     * screen: a picture's own pane, the card in the document that embeds it, the attachment on the
     * message it came in on. See `ShellEventMap["blob.safetyChanged"]`.
     */
    async setSafety(blobId, containerId, safety) {
        const blob = await setBlobSafety(api, blobId, containerId, safety);
        shellEvents.emit("blob.safetyChanged", { blobId, safety: blob.safety });
        return blob;
    }
};

/**
 * How often a waiting export is asked about, and how long the waiting lasts by default.
 *
 * A second, because a render is a browser launch plus a page load and nothing about it finishes in
 * less; two minutes, because that is longer than any container this product has and short enough that
 * a stuck render service is reported as one rather than as a button that never comes back.
 */
const EXPORT_POLL_MS = 1000;
const EXPORT_TIMEOUT_MS = 120_000;

const exportApi: ExportApi = {
    /**
     * What this container can become, asked of its own type (§5.2).
     *
     * Answered here rather than by the server, because the answer lives in a plugin's browser bundle
     * and no server has ever run one. It is also why this is the only part of the export path that is
     * not a job: a menu that has to wait on a queue to know what to put in itself is a menu that
     * opens empty.
     *
     * A type that declares nothing offers a print and a picture; a container whose plugin is not
     * installed offers nothing at all, which is the honest answer and stops a menu offering an export
     * that would fail a minute later in another process.
     */
    async formatsFor(containerId) {
        const container = await ensureContainer(containerId);
        const registration = containerTypeFor(container.type);
        if (!registration) {
            return [];
        }
        if (!registration.impl.exportFormats) {
            return [...defaultExportOffers];
        }
        // A detached root, because nothing is drawn: this asks the type a question about a container
        // and the answer is a list. A context needs one, and handing it a root that is on the page
        // would put a plugin's teleports somewhere a menu is about to be.
        const context = createContainerContext({
            pluginId: registration.pluginId,
            containerId,
            mode: "embed",
            root: document.createElement("div").attachShadow({ mode: "open" })
        });
        try {
            return await registration.impl.exportFormats(context.ctx);
        } finally {
            context.dispose();
        }
    },

    /** The container as part of a message body, asked of its own type in the same detached way. */
    async messagePartFor(containerId) {
        const container = await ensureContainer(containerId);
        const registration = containerTypeFor(container.type);
        if (!registration?.impl.toMessage) {
            return undefined;
        }
        const context = createContainerContext({
            pluginId: registration.pluginId,
            containerId,
            mode: "embed",
            root: document.createElement("div").attachShadow({ mode: "open" })
        });
        try {
            return await registration.impl.toMessage(context.ctx);
        } finally {
            context.dispose();
        }
    },

    async render(containerId, options = {}) {
        const deadline = Date.now() + (options.timeoutMs ?? EXPORT_TIMEOUT_MS);
        let job = await api.createExport(containerId, options.mimeType ?? DEFAULT_EXPORT_MIME_TYPE);
        while (job.status === "queued" || job.status === "running") {
            if (options.signal?.aborted) {
                throw new Error("The export was cancelled");
            }
            if (Date.now() > deadline) {
                // The job itself is not cancelled: it is queued server-side and will finish there,
                // referenced by the container it renders. Only this wait gives up.
                throw new Error("The export is taking longer than expected; it will finish in the background");
            }
            await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
            job = await api.getExport(job.id);
        }
        if (job.status === "failed" || !job.blobId) {
            throw new Error(job.error ?? "The export failed");
        }
        const blob = await getBlob(api, job.blobId, containerId);
        return { blobId: blob.id, contentType: blob.contentType };
    }
};

/**
 * The shell's own compiled CSS, as something a shadow root can adopt.
 *
 * Taken from the document rather than imported, so it is whatever is actually on screen — Tailwind's
 * output is generated from the whole app at build time and there is no module to import that is
 * guaranteed to be the same bytes. Snapshotted once: adopting is by reference, so every embed on the
 * page shares this one object. A stylesheet edit during development therefore reaches an already
 * mounted embed on the next reload rather than on the next hot update, which is the price of not
 * shipping the shell's CSS twice.
 *
 * `:root` rules inside this snapshot match nothing here — a shadow root is not the document element —
 * and that is exactly right: the design tokens live on `:root` in the document and cross the boundary
 * by inheritance, so the utilities that read them resolve to the values the shell is using.
 */
let shellSheet: CSSStyleSheet | undefined;

function shellStylesheet(): CSSStyleSheet {
    if (shellSheet) {
        return shellSheet;
    }
    const rules: string[] = [];
    for (const source of document.styleSheets) {
        try {
            for (const rule of source.cssRules) {
                rules.push(rule.cssText);
            }
        } catch {
            // A cross-origin sheet refuses to open its rules. Nothing of ours is one, and a third
            // party's stylesheet is not something to copy into a container's root anyway.
        }
    }
    shellSheet = new CSSStyleSheet();
    shellSheet.replaceSync(rules.join("\n"));
    return shellSheet;
}

/**
 * The chrome around an embedded container, as a constructed stylesheet.
 *
 * An embed is mounted inside the *embedding* plugin's shadow root, where the shell's Tailwind output
 * does not reach — it is in the document, and a shadow root is not. So the chrome gets its own few
 * rules, written against the design tokens, which *do* cross the boundary by inheritance.
 *
 * The shell's sheet is adopted alongside it, *after* this one so that these rules win — but only into
 * this root, which holds nothing but the platform's own components: the caption, the placeholders,
 * and a core view like the agent's chat. A plugin is mounted one boundary further down by
 * `ContainerHost`, with its own sheets, and adopted styles do not cross into a nested root — so the
 * embedder still cannot style what it embeds, and a plugin still never sees a class of ours. Without
 * it a chat quoted in a document rendered as unstyled text: it is the shell's own component, and it
 * was the one thing here that had been left without the shell's stylesheet.
 */
const embedSheet = new CSSStyleSheet();
embedSheet.replaceSync(`
    :host { display: block; }
    .note-embedded-root, .note-embedded { block-size: 100%; min-inline-size: 0; }

    /*
     * The caption is part of the card's height, not extra height on top of it.
     *
     * Where the host gives the embed a box of its own — a drawing's canvas, a pane — the container
     * inside used to be told "100% of the card" *below* a caption strip, so the card was always taller
     * than its box by exactly the height of that strip, and the whole thing scrolled by the same
     * amount. A column with the body as the flexible part is the same layout without the arithmetic.
     */
    .note-embedded { display: flex; flex-direction: column; min-block-size: 0; }
    .note-embedded > [data-slot="container-host"] { flex: 1 1 auto; min-block-size: 0; }

    /*
     * A reference: the container as a badge inside a sentence (§7.1). Sized in \`em\` throughout so it
     * rides the text it sits in rather than a fixed size chosen against one font — and \`inline-flex\`
     * on the host too, because the badge is a word in a line, not a block that happens to be short.
     */
    :host(.note-reference-host) { display: inline; }
    .note-reference {
        display: inline-flex;
        align-items: center;
        gap: 0.3em;
        max-inline-size: 22em;
        padding: 0.05em 0.45em 0.1em 0.35em;
        border: 1px solid var(--border);
        border-radius: 0.5em;
        background: var(--muted);
        color: var(--foreground);
        font: inherit;
        font-size: 0.9em;
        line-height: 1.5;
        vertical-align: baseline;
        cursor: pointer;
    }
    .note-reference:hover { background: var(--accent); color: var(--accent-foreground); }
    .note-reference:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
    .note-reference-icon { inline-size: 0.9em; block-size: 0.9em; flex: none; color: var(--muted-foreground); }
    .note-reference-title { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .note-reference-denied { color: var(--muted-foreground); cursor: default; }
    .note-embedded-message {
        margin: 0;
        padding: 0.75rem 1rem;
        color: var(--muted-foreground);
        font-size: 0.875rem;
    }

    /*
     * The caption on a referenced embed. It sits *inside* the card the host drew, as its top strip,
     * so the border already on screen is the caption's border too and the embed does not grow a
     * second outline. Contained types never get here — see \`EmbeddedContainer\`.
     */
    .note-embedded-head {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        inline-size: 100%;
        padding: 0.375rem 0.625rem;
        border: 0;
        border-block-end: 1px solid var(--border);
        background: var(--muted);
        color: var(--muted-foreground);
        font: inherit;
        font-size: 0.8125rem;
        line-height: 1.4;
        text-align: start;
        cursor: pointer;
        transition: padding-inline-end 140ms ease;
    }
    .note-embedded-head:hover { color: var(--foreground); }
    .note-embedded-head:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }

    /*
     * The strip gets out of the way of the host's own ⋯ button.
     *
     * The editor draws that button over the card's top right corner — outside this shadow root, so
     * nothing in here can lay out around it — and it appeared *on top of* the caption, over the tail
     * of the title in a narrow pane and over the location in a wide one. The width it needs is given
     * back only while it is on screen, so a caption nobody is pointing at still gets the whole strip,
     * and the text slides rather than jumping: the button fades in over 120ms and this is the same
     * gesture from the other side.
     *
     * **Whether it is on screen is the editor's answer, read rather than reconstructed.** This asked
     * \`:host(:hover)\` once, which is the nearest thing a shadow root can say about the world outside
     * it and is not the same question: the button is a sibling of this host, so pointing *at* the ⋯
     * takes the pointer off the card and the strip took its room back underneath a button that was
     * still there. \`--cm-note-embed-menu-shown\` is 1 exactly while the button is up, set on the
     * wrapper by \`editor-document/src/style.css\` and inherited through the boundary the way the
     * measured extents are — so the room and the button cannot disagree about anything, including the
     * states neither file has thought of yet.
     *
     * Multiplied rather than switched on, because a custom property cannot carry a selector: 0 leaves
     * the padding the base rule sets, 1 adds the button's square and the air around it.
     *
     * And only where there **is** a button: \`data-note-embed-menu\` is set by the widget that appends
     * one, so an embed in rendered markdown — a chat message, a mail, an export — keeps the whole
     * strip. Without that condition every one of those slid its caption aside on hover to make room
     * for a control that does not exist there, which is an animation announcing nothing.
     */
    :host([data-note-embed-menu]) .note-embedded-head {
        padding-inline-end: calc(0.625rem + var(--cm-note-embed-menu-shown, 0) * 1.875rem);
    }

    @media (prefers-reduced-motion: reduce) {
        .note-embedded-head { transition: none; }
    }

    .note-embedded-icon { inline-size: 0.875rem; block-size: 0.875rem; flex: none; }

    /*
     * The caption is one line and stays one line. A wrapped three-line header above a one-line quote
     * reads as the embed's content rather than its label, so everything here is \`nowrap\` and the two
     * flexible parts ellipsize instead — \`min-inline-size: 0\` because a flex item's floor is its
     * content width, and without it the title pushes the location out of the strip rather than
     * shortening.
     */
    .note-embedded-title {
        min-inline-size: 0;
        color: var(--foreground);
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .note-embedded-type {
        flex: none;
        padding: 0.0625rem 0.375rem;
        border-radius: 9999px;
        background: var(--background);
        font-size: 0.6875rem;
        text-transform: lowercase;
    }
    /*
     * The location gives up its space first. Which of the two matters more depends on the reader, but
     * the title is what identifies the container and the path only tells them apart — so when the card
     * is a table cell wide, the title is the half worth keeping.
     */
    .note-embedded-where {
        min-inline-size: 0;
        margin-inline-start: auto;
        padding-inline-start: 0.5rem;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        opacity: 0.75;
    }
`);

/**
 * The ids of every container already mounted between `element` and the top of the page.
 *
 * It walks the DOM rather than threading a depth counter through the plugin API because the chain
 * crosses boundaries a value cannot: each container instance is a separate Vue application inside its
 * own shadow root, mounted by whichever plugin asked for it. `data-note-container` — set by
 * `ContainerHost`, never by a plugin — is the only thing they all share, and hopping
 * `getRootNode().host` is what makes shadow roots walkable at all.
 */
/**
 * The view an element is inside, by walking out through the shadow roots to the nearest mount point
 * that declared one (`ContainerHost`, and every embed below it).
 *
 * The same walk as {@link containerChain} and for a related reason: an embed is mounted by a plugin
 * that has no idea which tab it is in, and the shell does — but only from where the element sits in
 * the page. What it buys is that a mail thread embedded in a folder's reading pane keeps its own view
 * state, under the tab's, and loses it when that tab closes.
 */
function viewKeyOf(element: HTMLElement): string | undefined {
    let node: Node | null = element;
    while (node) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return undefined;
        }
        const key = node.dataset.noteViewKey;
        if (key) {
            return key;
        }
        const next: Node = node.parentElement ?? node.getRootNode();
        if (next === node) {
            return undefined;
        }
        node = next;
    }
    return undefined;
}

function containerChain(element: HTMLElement): string[] {
    const ids: string[] = [];
    let node: Node | null = element;
    while (node) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return ids;
        }
        const id = node.dataset.noteContainer;
        if (id) {
            ids.push(id);
        }
        // `getRootNode()` on a detached element returns that element, so the obvious loop never
        // terminates — and it freezes the tab rather than failing, because it never yields.
        const next: Node = node.parentElement ?? node.getRootNode();
        if (next === node) {
            return ids;
        }
        node = next;
    }
    return ids;
}

/**
 * Whether this container, drawn in this element, is a **page**: a place with an undo stack, a
 * selection and a set of drags of its own, rather than a block of the page above it (ADR 0084).
 *
 * Two questions, and they are genuinely different ones.
 *
 * **Can this kind of thing be part of a page?** `ContainerTypeImpl.partOfPage`. A table can — it was
 * made on the page it is on, it lives there, and it is a container at all only because that is how
 * concurrent editing of a grid works. An embedded document cannot: it is a page itself (ADR 0083).
 * The default is `false`, so a type that has said nothing is a page, which is the conservative answer
 * — a drawing has an undo stack of its own and being embedded should not take it away.
 *
 * **Is *this one* part of *this* page?** Where it is filed. The same table embedded on a second page
 * is a reference there, pointing at something that lives elsewhere, and must not join that page's
 * undo. So the container's parent has to be the container whose view this is drawn inside, which is
 * what {@link containerChain} answers — the DOM, because that is where "the page it is on" is a fact
 * rather than an inference.
 *
 * A miss on either lookup means **page**: an unknown type, a container row not fetched yet, a plugin
 * that has not loaded. Getting this wrong in that direction gives an editor its own undo stack, which
 * is what it had before any of this; the other direction would splice two documents' histories
 * together on a guess.
 */
export function isAPage(type: string, container: { id: string; parentId: string | null }, element: Element): boolean {
    if (containerTypeFor(type)?.impl.partOfPage !== true) {
        return true;
    }
    const host = element instanceof HTMLElement ? containerChain(element).find((id) => id !== container.id) : undefined;
    return host === undefined || host !== container.parentId;
}

/**
 * Waits until `element` is in the document, for up to half a second of frames.
 *
 * A CodeMirror widget builds its DOM *before* the editor inserts it, so an embed's host element is
 * detached at the moment the plugin asks us to fill it — and an element with no ancestors cannot be
 * asked what is above it. Everything that depends on the answer has to wait for this.
 *
 * The budget is generous because the answer is used to **refuse** a mount, not to delay one: a
 * connected element returns on the first check and pays nothing, and only an element that never
 * arrives waits out the whole thing. Thirty frames is far past any real insertion and still finite.
 */
async function whenConnected(element: HTMLElement): Promise<boolean> {
    for (let attempt = 0; attempt < 30 && !element.isConnected; attempt += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return element.isConnected;
}

function placeholder(message: string): HTMLElement {
    const element = document.createElement("p");
    element.className = "note-embedded-message";
    element.textContent = message;
    return element;
}

/**
 * What a container type asks its host to draw around it when it is embedded, or `card` when it has no
 * opinion (`ContainerTypeImpl.embedChrome`).
 *
 * Answering this is the *host's* job, and for a long time nobody did it: the property was declared,
 * the table plugin set it to `none`, the editor had the rule that honours it, and no code ever put
 * the attribute on the element — so an embedded table was drawn inside a card it had explicitly asked
 * not to have, a second frame around content that has borders of its own.
 *
 * Both lookups can miss, and a miss is not an error. The type is unknown until the container row has
 * been fetched, and `embedChrome` is unknown until the plugin that declares the type has loaded; both
 * fall back to `card`, which is the documented default and the safer thing to draw.
 *
 * The type gets the last word about *this one instance* through `ContainerTypeImpl.embedShape`, which
 * is asked here because this is where both halves of the question are in hand: the row, and the page
 * it is being drawn on. It is how a screenshot pasted into a document is a picture and the same file
 * embedded elsewhere is a card.
 */
type DrawnShape = { chrome: "card" | "none"; size: "natural" | "measure" | "page"; keepsAspect: boolean };

const CARD: DrawnShape = { chrome: "card", size: "measure", keepsAspect: false };

/** A document five headings deep is a document; past that, whatever is up there is not this page. */
const INSIDE_THE_PAGE = 8;

/**
 * Whether the container drawn here is filed **anywhere inside the one it is being drawn inside** —
 * the `contained` half of `ContainerTypeImpl.embedShape`.
 *
 * The same second half {@link isAPage} asks, and asked for the same reason: the type says what a kind
 * of thing can be, and where the instance is filed says whether this one is it. A screenshot pasted
 * into a page is filed on that page; the same picture embedded on a second page is a file that lives
 * elsewhere, and a card is how the reader is told so.
 *
 * ## Inside, and not merely directly under
 *
 * This compared the parent with the host and nothing else, and that is wrong about the commonest
 * document there is: **a document's headings are containers** (ADR 0011), so a picture pasted under a
 * heading is filed under that heading's `document.section`, two or three levels down in a page whose
 * text is one string. Reported 2026-09-21 — a picture in "New Document" wearing the card again, and
 * it was two sections deep. Nothing about it is somewhere else; the tree simply has more joints in it
 * than the text does.
 *
 * So the walk climbs, and **only through containers the platform derives from their parent's own
 * content** (`derived`, the manifest flag): a document's sections and its code blocks are the whole
 * of that list today, and each of them exists because of something written in the page above it. Any
 * other ancestor is a place of its own — a directory, a mail folder, another document — and stops the
 * walk, which is what keeps a picture that lives in a mail a card when a page quotes that mail. An
 * unknown type stops it too, which is the safe direction: a card is what everything had before this.
 *
 * `false` for an element that names no container above it — a mail body, a fragment the render
 * service is drawing on its own.
 */
async function containedIn(
    container: { id: string; parentId: string | null },
    element: HTMLElement,
    within: string | undefined
): Promise<boolean> {
    // A host drawing another container's text inline says whose it is (`UiApi.embed`'s `within`): a
    // room draws its messages, and a picture pasted into one is filed under the message, not the room.
    const host = within ?? containerChain(element).find((id) => id !== container.id);
    if (host === undefined || container.parentId === null) {
        return false;
    }
    // **Both sides climb, and the answer is whether they meet on the same page.** Asking only whether
    // the picture's parent is at or under the host was right for a page and wrong for one of its
    // headings: open the *section* and the surface is the section, while the picture is filed on the
    // document above it — so a picture that had no card in the page grew one the moment the section it
    // is written in was opened on its own. Reported 2026-09-21. A section is the page's own content
    // (`derived`), so the page either of them belongs to is found the same way from either end.
    const page = await pageOf(container.parentId);
    return page !== undefined && (page === host || page === (await pageOf(host)));
}

/**
 * The container this one is *part of the content of* — itself, unless it is derived from a page above
 * it, in which case that page (ADR 0011: a document's headings and code blocks are containers).
 *
 * Stops at anything the platform does not derive: a directory, a mail folder, another document. That
 * is what keeps a picture that lives in a mail a card when a page quotes that mail, and a type nobody
 * can identify stops the walk too, which is the safe direction — a card is what everything had before
 * any of this.
 */
async function pageOf(containerId: string): Promise<string | undefined> {
    let id = containerId;
    for (let step = 0; step < INSIDE_THE_PAGE; step += 1) {
        const row = containersById.get(id) ?? (await findContainer(id));
        if (!row) {
            return undefined;
        }
        if (!isDerived(row.type) || row.parentId === null) {
            return id;
        }
        id = row.parentId;
    }
    return id;
}

async function embedShapeFor(
    containerId: string,
    element: HTMLElement | undefined,
    within?: string
): Promise<DrawnShape> {
    try {
        const container = containersById.get(containerId) ?? (await findContainer(containerId));
        if (!container) {
            return CARD;
        }
        await ensurePluginsLoaded();
        const impl = containerTypeFor(container.type)?.impl;
        // `partOfPage` reading out loud: a block of the page needs no card, because a card says "a
        // different container" about something that is part of this one (ADR 0084). Still separately
        // settable — a citation is drawn without a card because it is prose, and is not a block.
        const chrome = impl?.embedChrome ?? (impl?.partOfPage === true ? "none" : "card");
        const shape = { chrome, size: impl?.embedSize ?? "measure", keepsAspect: false };
        // The type's last word, about this one row in this one place (`ContainerTypeImpl.embedShape`).
        // A file is the type this exists for: what it holds was decided by whoever uploaded into it.
        const refined = impl?.embedShape?.({
            container,
            contained: element !== undefined && (await containedIn(container, element, within))
        });
        return refined ? { ...shape, ...refined } : shape;
    } catch {
        // Forbidden, deleted, or a registry that will not load. `EmbeddedContainer` renders the
        // placeholder for the first two, and a placeholder wants the card — at the width of a card,
        // since a sentence about not being allowed to look is prose in a box like any other.
        return CARD;
    }
}

/** What `ui.embed` is asked with, beyond the container and the element. */
type EmbedOptions = Parameters<UiApi["embed"]>[2];

/**
 * Writes the decided shape onto the element the caller owns, where the host's stylesheet and its
 * resize handles read it.
 */
function applyEmbedShape(element: HTMLElement, shape: DrawnShape, chrome: string, options: EmbedOptions): void {
    element.dataset.noteEmbedChrome = chrome;
    // How wide the type wants to be, said the same way and read by the same stylesheet
    // (`ContainerTypeImpl.embedSize`). A reference is a word in a sentence: it takes the line
    // it is in and is never capped, whatever the type it names would say about its own card.
    element.dataset.noteEmbedSize = options?.mode === "reference" ? "page" : shape.size;
    /*
     * And whether what is about to be drawn keeps its proportions (`EmbedShape.keepsAspect`).
     *
     * Read by the editor, which is the only host that offers a resize: a picture is dragged
     * from its bottom edge and its corner as well as its side, and everything else is a box
     * whose height is nobody's to choose. Said on the element rather than passed in for the
     * reason the two above are — the handles are drawn *outside* this shadow root, by the
     * host.
     */
    if (shape.keepsAspect && options?.mode !== "reference") {
        element.dataset.noteEmbedAspect = "";
    } else {
        delete element.dataset.noteEmbedAspect;
    }
}

/**
 * Re-asks the shape once, when a container that was not known at mount time arrives; returns the
 * watcher's stop. `showing` is read after the answer comes back, so a disposed embed is left alone.
 */
function reshapeWhenKnown(
    containerId: string,
    element: HTMLElement,
    mounts: boolean,
    options: EmbedOptions,
    shape: Ref<DrawnShape>,
    applyShape: () => void,
    life: { showing: boolean }
): () => void {
    let known = containersById.get(containerId) !== undefined;
    return watch(
        () => containersById.get(containerId),
        async (row) => {
            if (known || !row) {
                return;
            }
            known = true;
            const next = await embedShapeFor(containerId, mounts ? element : undefined, options?.within);
            // The stop handle cannot cancel an answer already on its way, and the element this
            // would write on belongs to whoever called.
            if (!life.showing) {
                return;
            }
            shape.value = next;
            applyShape();
        }
    );
}

/**
 * Mounts `EmbeddedContainer` into a fresh point inside `root`, themed and keyed under the view the
 * element is in. Returns the app and the theme watcher's stop.
 */
function mountEmbedded(
    element: HTMLElement,
    root: ShadowRoot,
    containerId: string,
    chrome: ComputedRef<"card" | "none">,
    options: EmbedOptions
): { app: ReturnType<typeof createApp>; stopTheme: () => void } {
    const readonly = options?.readonly === true;
    // Mounted into an element inside the root rather than into the root itself: Vue's `mount`
    // takes an `Element`, and `ContainerHost` does the same one level down.
    const point = document.createElement("div");
    point.className = "note-embedded-root";
    // Token values inherit across the boundary, but Tailwind's `dark:` variant compiles to a
    // `.dark` ancestor selector and a descendant combinator does not — the same reason
    // `ContainerHost` mirrors the class onto its own mount point.
    const applyTheme = () => point.classList.toggle("dark", theme.value === "dark");
    applyTheme();
    const stopTheme = watch(theme, applyTheme);
    root.replaceChildren(point);

    // Nested under whatever view this element is inside, so an embedded container's own view state
    // — which message of a thread is open, where its reader had scrolled — belongs to the tab it
    // is being read in and dies with it.
    const host = viewKeyOf(element);
    const viewKey = host ? nestedViewKey(host, containerId) : undefined;
    if (viewKey) {
        point.dataset.noteViewKey = viewKey;
    }

    // Mounted through a render function rather than as the root component itself, so that the
    // chrome above stays a live prop: `createApp`'s root props are read once and never again, and
    // the caption has to go when the frame does.
    const app = createApp({
        render: () =>
            h(EmbeddedContainer, {
                containerId,
                mode: options?.mode ?? "embed",
                chrome: chrome.value,
                // Not an attribute like `chrome` beside it: the frame is drawn by the host
                // *around* this element and needs to be visible from out there, while the caption
                // is drawn inside the shadow root by the component itself and nothing outside has
                // any business styling it.
                caption: options?.caption !== false,
                readonly,
                viewKey
            })
    });
    app.config.errorHandler = (error, _instance, info) => {
        logger.error(`embedded container ${containerId} failed`, info, error);
    };
    app.mount(point);
    return { app, stopTheme };
}

/** Draws a sentence in place of the embed, and returns the disposer `ui.embed` resolves to. */
function refuseEmbed(root: ShadowRoot, drawn: () => void, sentence: string): () => void {
    drawn();
    root.replaceChildren(placeholder(sentence));
    return () => root.replaceChildren();
}

/** `ui.embed`; see `UiApi.embed`. */
async function embed(containerId: string, element: HTMLElement, options: EmbedOptions): Promise<() => void> {
    /*
     * **Space, before there is anything to put in it.**
     *
     * Everything below this line is asynchronous: the container's type has to be looked up, the
     * plugin's bundle fetched, its component mounted. Until that lands the element is empty and
     * therefore *nothing tall*, so a card drawn around it is a title bar with a hairline under it
     * — and then the content arrives and it jumps to its full height. A chat room with several in
     * it opens as a stack of bars popping one after another.
     *
     * The attribute says "on its way"; the stylesheet gives it a small quiet body while it is
     * there (`editor-document/style.css`). It cannot say *how* tall, because only the container
     * knows that and it is not here yet — what it buys is a card that looks like a card from the
     * first paint instead of a glitch, and the change when the content lands is one small step
     * rather than the whole height of the thing.
     */
    element.dataset.noteEmbedLoading = "";
    const drawn = (): void => {
        delete element.dataset.noteEmbedLoading;
    };

    // Its own shadow root, one level inside the embedding plugin's: the embedded plugin gets the
    // isolation every container instance gets, and the embedder cannot style what it embeds.
    const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
    root.adoptedStyleSheets = [shellStylesheet(), embedSheet];
    // A shadow host is `display: block` by default here; a reference is a word in a sentence.
    element.classList.toggle("note-reference-host", options?.mode === "reference");

    // Marked on the element the caller owns rather than passed to what is mounted inside it: the
    // frame is drawn by the *host* — the editor's `.cm-note-embed` rule — and it is drawn around
    // this element, which the embedded container cannot reach from inside its shadow root. The
    // same answer goes in as a prop, because the caption belongs to whatever the frame contains.
    // A reference is a badge, and a badge is never in a card: it sits inside a sentence.
    // A reference is a badge and is never in a card; otherwise the host's opinion wins if it has
    // one, because a host that draws its own caption knows something the type cannot: that the
    // shell's would be the second one on screen.
    //
    // **Asked of a connected element**, because half the answer is where on the page this is:
    // whether the container is filed under the one it is being drawn inside (`embedShapeFor`).
    // A CodeMirror widget builds its DOM before the editor inserts it, so the wait below is the
    // same one the recursion guard already needed, moved up to where the first question is asked.
    const mounts = options?.mode !== "reference";
    // It fails **closed**, and that is the part worth keeping. An element that never joins the
    // page cannot be asked what is above it, so there is no chain to check and no way to know
    // whether mounting here recurses; mounting anyway would spawn an embed that does the same,
    // detached and invisible, for as long as there is memory. Refusing costs nothing in exchange,
    // because an element outside the document renders to nobody either way.
    if (mounts && !(await whenConnected(element))) {
        return refuseEmbed(root, drawn, "This embed could not be placed on the page.");
    }
    const shape = shallowRef(await embedShapeFor(containerId, mounts ? element : undefined, options?.within));
    const chrome = computed(() => (options?.mode === "reference" ? "none" : (options?.chrome ?? shape.value.chrome)));
    const applyShape = (): void => applyEmbedShape(element, shape.value, chrome.value, options);
    applyShape();
    /*
     * **And asked again if that was decided without the container**, once it turns up.
     *
     * Taking a picture out of a page trashes it (ADR 0011), so the undo that puts the text back
     * mounts the embed while the row is still in the trash — no row, nothing to be part of, and
     * the picture came back wearing the card of something that lives somewhere else, and kept it
     * until the tab was reloaded. Reported 2026-09-21. The restore lands a settle later and
     * pushes the row (ADR 0103), which is the trigger here; `EmbeddedContainer` below is what
     * holds the id open for as long as this is on screen, and so what makes the row arrive at
     * all.
     *
     * **Only that one transition**, rather than every change to the row — which is the shape
     * this had first, and it was worse than the bug. The other half of the answer is a walk up
     * from this element (`containedIn`), so a re-ask while the element is between renders, or one
     * whose walk cannot reach a parent, answers "card" about a picture that is perfectly well
     * filed: the handles for resizing it vanish, mid-drag. A shape decided *with* the row in hand
     * is an answer, and answers are not revisited; a shape decided without one is not an answer
     * about that container at all.
     */
    const life = { showing: true };
    const stopShape = reshapeWhenKnown(containerId, element, mounts, options, shape, applyShape, life);

    /*
     * Whether there is anything to draw, said on the element the caller owns.
     *
     * A host that *decides* whether to embed at all needs this, and it cannot be an exception: a
     * document with a deleted container in it should keep saying so where the container was, so
     * the placeholder below is right for that case and the caller must not be interrupted. But an
     * invitation drawn as its event, or a message showing what an attachment was exported from,
     * are offers — and an offer that resolves to "you do not have access to this container" is an
     * empty grey box where the reader expected either a thing or nothing at all. Both of those
     * read this and fall back to the file they already have.
     *
     * The same attribute convention as `data-note-embed-chrome` right above, and read the same
     * way: after the mount resolves, off the element that was passed in.
     */
    // `containerAvailable`, not `findContainer`: hosts *act* on "unavailable" — an invitation
    // falls back to its `.ics`, a calendar card closes — so it is only said of a container that is
    // really not there for this reader. A copy still levelling (across a closed socket too) is
    // waited for; a read that failed without a refusal is not an answer, so the embed is mounted
    // and `EmbeddedContainer`'s live presence says what there is once it can be said.
    const available = await containerAvailable(containerId).catch((error: unknown) => {
        logger.debug(`could not tell whether ${containerId} is available`, error);
        return true;
    });
    element.dataset.noteEmbedState = available ? "ready" : "unavailable";

    // The last-resort guard against a loop of embeds. `ContainerApi.canEmbed` is what stops one
    // being *written*; this is what stops one already in a document from mounting containers until
    // the tab dies — a document written before that check existed, or one whose mirror had not yet
    // caught up with the keystroke that closed the ring.
    //
    // **A reference is exempt, and has to be.** It draws an icon and a name and mounts nothing at
    // all, so a chain of them cannot recurse, and a document naming itself is an ordinary thing to
    // write — the badge is how you point at the page you are on. Guarding it was a real bug: a
    // container dropped into itself is *deliberately* degraded to a reference, and this then
    // replaced that reference with a message about embedding, which is not what it was.
    if (mounts && containerChain(element).includes(containerId)) {
        return refuseEmbed(root, drawn, "This container is already open further up; it cannot embed itself.");
    }

    const { app, stopTheme } = mountEmbedded(element, root, containerId, chrome, options);
    drawn();
    return () => {
        life.showing = false;
        stopShape();
        stopTheme();
        app.unmount();
    };
}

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
    open(containerId, openOptions) {
        // The shell's one door (§6.3), and a **temporary** tab unless the caller says otherwise
        // (ADR 0028): a click on something inside a page is a glance, as a single click in the sidebar
        // is, and the next one replaces it rather than piling up beside it.
        //
        // And captured unless the caller says otherwise (ADR 0028): a chip, an embed, a citation, a
        // "go to what this came from" are navigation, and navigation lands where a person can act.
        void openContainer(containerId, {
            exact: openOptions?.exact === true,
            preview: openOptions?.permanent !== true
        });
    },
    embed,
    pickContainer: (options) => requestContainer(options),
    pickIcon: (options) => requestIcon(options),
    containerIcon: (container) => containerIcon(container),
    icon: (name) => {
        // The chunk is loaded on demand and the component re-resolves when it lands, so this may be
        // called straight from a template before lucide is in the page.
        ensureIcons();
        return resolveIcon(name);
    },
    // Both are overwritten per plugin in `createPluginContext`: a button and a tab have to be
    // attributable to the bundle that asked for them, so that unloading takes them away.
    corner: () => () => undefined,
    views: {
        open: () => Promise.resolve(undefined),
        tab: () => computed(() => undefined),
        setContainer: () => undefined
    },
    openContainers: () => openContainerIds(),
    drag: {
        // The shell's own drag record has more in it — where the drag started, which tab, which block
        // of which document — and none of that is a plugin's business. Narrowed to the one thing a
        // drop target asks: is there a container on the pointer.
        active: computed(() => (activeDrag.value ? { containerId: activeDrag.value.containerId } : undefined)),
        end: () => endDrag()
    },
    previewImage: (images, options) => previewImages(images, options),
    tooltip: (element, label, options) => attachTooltip(element, label, options),
    reserve: (element) => reserveSpace(element)
};

/**
 * The shell's own embed mounter, for **core views** — the chat and a document's sections, which are
 * rendered in this bundle rather than by a plugin and so never receive a `PluginContext`.
 *
 * It is `ui.embed` and not a copy of it deliberately. Everything that makes an embed safe lives in
 * there — the shadow root, the adopted stylesheets, the theme mirror, and the loop guard that stops a
 * document mounting itself — and a second implementation would be a second place for all four to be
 * got wrong.
 */
export function embedRenderer(): UiApi["embed"] {
    return ui.embed;
}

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
        },
        get userValues(): Ref<Record<string, unknown>> {
            const existing = userSettingsRefs.get(pluginId);
            if (existing) {
                return existing;
            }
            const created = ref<Record<string, unknown>>({});
            userSettingsRefs.set(pluginId, created);
            return created;
        },
        async setUser(values: Record<string, unknown>): Promise<void> {
            const updated = await api.updatePluginUserSettings(pluginId, values);
            const target = userSettingsRefs.get(pluginId);
            if (target) {
                target.value = updated;
            }
        }
    };
}

/**
 * The one place a plugin action is stopped for want of a server.
 *
 * **Why here and not on the buttons.** Twenty-one actions across five plugins go through `rpc`, and
 * exactly three of them may be queued — mail's `send` and `sendInvitation`, rocketchat's `send`. A
 * rule spread over twenty-one call sites is one that is wrong in a few of them within a month, and
 * the list of who may wait is not the plugin's to hold anyway: it is the manifest's, published to the
 * shell precisely so that the offline half can read it.
 *
 * The desktop app already answers this on its own — `origin.ts` refuses a non-deferrable action with
 * a 503 that says why — and this does **not** replace it. The app is the authority, because it is the
 * thing that finds out by trying whether the server is there. This is the same answer given earlier
 * and more cheaply, and it is the *only* answer in a browser, where a lost network is a `TypeError`
 * from `fetch` with nothing in it for a person to read.
 *
 * Deliberately silent on `connecting`. A reconnection is usually over before a click lands, and
 * refusing during one would turn every deploy into a minute of a product that says no.
 */
function refuseWhenUnreachable(pluginId: string, action: string): void {
    if (reachability.value !== "offline") {
        return;
    }
    const deferrable = loaded.get(pluginId)?.runtime.deferrable ?? [];
    if (deferrable.includes(action)) {
        // It may wait. The desktop app queues it and answers 202; a browser has nowhere to put it and
        // fails on its own, which is the honest outcome there.
        return;
    }
    throw new Error("This needs the server, and this machine cannot reach it.");
}

/**
 * A socket channel for this plugin: frames sent are tagged with the channel's name, and only frames
 * on that channel reach a listener. A channel the manifest did not declare sends and hears nothing,
 * with a warning.
 */
function pluginChannel(pluginId: string, name: string): PlatformChannel {
    const granted = (): boolean => (loaded.get(pluginId)?.runtime.platformChannels ?? []).includes(name);
    return {
        send(message) {
            if (!granted()) {
                logger.warn(`${pluginId} did not declare the socket channel ${name}`);
                return;
            }
            // Cast because the union of client messages is the *shell's* vocabulary and a
            // plugin's channel is deliberately outside it: what may be said on a channel is
            // the server's business, and it validates every frame it receives.
            connection.send({ ...message, channel: name } as unknown as ClientMessage);
        },
        on(listener) {
            if (!granted()) {
                logger.warn(`${pluginId} did not declare the socket channel ${name}`);
                return () => undefined;
            }
            return connection.on((message) => {
                if ((message as { channel?: string }).channel === name) {
                    listener(message as unknown as Record<string, unknown>);
                }
            });
        }
    };
}

/**
 * The platform's own API, over the path prefixes this plugin's manifest declared (ADR 0052).
 *
 * The **shell** makes the request, with the shell's access token, which is the point: a plugin never
 * holds a credential, and the server applies `requirePermission` exactly as it does to a click in the
 * shell's own UI. What the manifest buys is a readable answer to "what can this bundle reach", and a
 * refusal here rather than a request nobody declared.
 *
 * A prefix match on the path, with the boundary checked, so `/api/workflows` grants
 * `/api/workflows/:id/runs` and never `/api/workflows-admin`. Query strings are part of the path as
 * written and are matched with it.
 */
function createCoreApi(pluginId: string): CoreApi {
    return {
        reachability,
        async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
            const granted = loaded.get(pluginId)?.runtime.platformApi ?? [];
            if (!granted.some((prefix) => path === prefix || path.startsWith(prefix.replace(/\/$/, "") + "/"))) {
                throw new Error(`${pluginId} did not declare the platform route ${path}`);
            }
            return api.request<T>(path, {
                ...(init.method && { method: init.method }),
                ...(init.body !== undefined && { body: init.body })
            });
        },

        preferences: {
            values: computed(() => {
                const declared = new Set(loaded.get(pluginId)?.runtime.platformPreferences ?? []);
                return Object.fromEntries(
                    Object.entries(userSettings.value).filter(([key]) => declared.has(key))
                ) as Record<string, unknown>;
            }),
            async set(patch: Record<string, unknown>): Promise<void> {
                // Refused outright rather than filtered with a warning. Filtering let the chat plugin
                // resolve, toast "New chats go to …" and write nothing for four weeks: a caller that
                // is told it succeeded has no reason to look at the console.
                const declared = new Set(loaded.get(pluginId)?.runtime.platformPreferences ?? []);
                const undeclared = Object.keys(patch).filter((key) => !declared.has(key));
                if (undeclared.length > 0) {
                    throw new Error(`${pluginId} did not declare the preference ${undeclared.join(", ")}`);
                }
                if (Object.keys(patch).length > 0) {
                    await updateUserSettings(patch as Parameters<typeof updateUserSettings>[0]);
                }
            }
        },

        channel(name: string): PlatformChannel {
            return pluginChannel(pluginId, name);
        }
    };
}

/**
 * Opens a document and ties its lease to whoever owns this context. The handle comes back immediately
 * — `ready` is what carries the outcome, and a plugin that wants to render a skeleton needs the handle
 * before the socket has answered. A container the server refuses rejects `ready` with a
 * {@link DocumentAccessError}; nothing is checked here, because the ACL guard on `subscribe` is the
 * only place that decides (CLAUDE.md §4.2).
 *
 * The lease is registered as a disposer rather than trusted to the plugin, so a plugin that forgets to
 * release cannot leak a subscription for as long as the tab lives.
 */
function openDocument(containerId: string, disposers: (() => void)[]): Promise<DocumentHandle> {
    const lease = documents.open(containerId);
    disposers.push(lease.release);
    return Promise.resolve(lease.handle);
}

/**
 * One plugin's context, reused, for search rows drawn where there is no container to stand in.
 *
 * The global palette searches everything and is attached to nothing, so a row that its type wants to
 * draw itself (`renderHit`) has no *searched* container's context to be handed. It still needs
 * `containers` and `blobs` — a chat row fetches the message to find out who said it — and those live
 * on the plugin's context, which needs no container at all.
 *
 * Memoised per plugin rather than made per row: a palette draws twenty of these and throws them away
 * on every keystroke, and the context is stateless enough to share. Cleared when the registry
 * reloads, so a rebuilt plugin does not keep the old one.
 */
const listContexts = new Map<string, PluginContext>();

export function pluginContextFor(pluginId: string): PluginContext {
    const existing = listContexts.get(pluginId);
    if (existing) {
        return existing;
    }
    const made = createPluginContext(pluginId);
    listContexts.set(pluginId, made);
    return made;
}

/** A fresh context for one plugin, bound to a container when one is given; `disposers` collects its cleanups. */
export function createPluginContext(
    pluginId: string,
    containerId?: string,
    disposers: (() => void)[] = []
): PluginContext {
    return {
        pluginId,
        platform: {
            version: pluginRuntime.version,
            theme,
            // The machine's clock and region in the desktop app, the browser's language otherwise
            // (`lib/system-clock.ts`) — so a plugin that names this locale agrees with one that does not.
            locale: formattingLocale(),
            // Plugins only ever run behind the router's auth guard, so there is a user by the time
            // any of this is constructed. The fallback is a shape, not a fiction: it exists so a
            // plugin reading `user.id` during a teardown race gets an empty string rather than a
            // crash, and an empty id simply picks a colour like any other.
            user: {
                id: currentUser.value?.id ?? "",
                displayName: currentUser.value?.displayName ?? "",
                email: currentUser.value?.email ?? ""
            }
        },
        containers: containerApi,
        blobs: blobApi,
        exports: exportApi,
        core: createCoreApi(pluginId),
        capabilities: createCapabilityRegistry({ pluginId, containerId }, openContainerContext, whenPluginsSettled),
        commands: createCommandRegistry(pluginId),
        settings: createSettingsApi(pluginId),
        ui: {
            ...ui,
            corner: (button) => {
                const release = registerCorner(pluginId, button);
                disposers.push(release);
                return release;
            },
            views: createViewApi(pluginId)
        },
        events: shellEvents,
        log: createPluginLogger(pluginId),
        // The plugin's own service, reached the only way a browser can reach one: through the
        // platform, which checks the permission first (ADR 0010). `pluginId` comes from the context
        // rather than from the caller, so a plugin cannot address somebody else's service.
        rpc: (request) => {
            refuseWhenUnreachable(pluginId, request.action);
            return api.callPlugin(pluginId, request);
        },
        document: (id: string) => openDocument(id, disposers)
    };
}

/**
 * `ui` for one mounted instance: the shell's, plus the tab it is being drawn in.
 *
 * Everything else in `ui` is the same for every plugin on the page and is a module-level object
 * shared by all of them. Only `open` has a question that depends on the caller — "replace *what*?" —
 * and the answer is the view key, which is `tab:<id>` for a tab and something else for an embed, an
 * export or a screenshot. Those have no tab to replace, so they get the shared object unchanged.
 */
function viewUi(viewKey: string | undefined, disposers: (() => void)[]): UiApi {
    const tabId = viewKey?.startsWith("tab:") ? viewKey.slice("tab:".length) : undefined;
    if (!tabId) {
        return ui;
    }
    disposers.push(() => presentInTab(tabId, []));
    // The tab's own view, and not something embedded in it (`tab:<id>/<containerId>`): a step offered
    // by an embed is a step in a view that back, pressed over the tab, is not about.
    const own = !tabId.includes("/");
    return {
        ...ui,
        showing(containerIds) {
            presentInTab(tabId, containerIds);
        },
        open(containerId, openOptions) {
            void openContainer(containerId, {
                exact: openOptions?.exact === true,
                // A tab whose subject moved is the same tab, not a glance at something new.
                preview: openOptions?.permanent !== true && !openOptions?.replace,
                ...(openOptions?.replace ? { replace: tabId } : {})
            });
        },
        backStep(label, go) {
            if (!own) {
                return () => {};
            }
            const withdraw = pushViewStep(tabId, { label, go });
            disposers.push(withdraw);
            return withdraw;
        }
    };
}

export interface ContainerContextOptions {
    pluginId: string;
    containerId: string;
    mode: RenderMode;
    root: ShadowRoot;
    /**
     * Which *view* this instance is, for `ctx.view` (`state/view-state.ts`) — a tab, or something
     * embedded inside one. Omitted where there is no such thing, an export or a screenshot, and the
     * plugin gets a scope that is real but goes nowhere.
     */
    viewKey?: string;
    /**
     * Mounted inside a host that is itself a reading surface, so `permission` is reported as `view`
     * whatever the row says.
     *
     * A clamp and never a grant — it can only lower what the server already decided, and every write
     * still goes through the API, which does not take this component's word for anything. What it
     * buys is that a plugin gets one question to answer instead of two: "may I edit?" rather than
     * "may I edit, and am I somewhere that edits are meaningful?". The table asked only the first and
     * offered grips, an add-row button and editable cells inside a document being read.
     */
    readonly?: boolean;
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
        ...createPluginContext(options.pluginId, options.containerId, disposers),
        // The shared `ui` with one thing added that only a *mounted view* can answer: which tab this
        // instance is in, so that `open(id, { replace: true })` can put something in its place.
        ui: viewUi(options.viewKey, disposers),
        containerId: options.containerId,
        container,
        permission: computed(() => (options.readonly === true ? "view" : container.value.permission)),
        mode: options.mode,
        root: options.root,
        view: options.viewKey ? viewScope(options.viewKey) : detachedViewScope(),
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

/**
 * The capability registry as the *shell* sees it (§2.5).
 *
 * Plugins get their own registry, scoped to their id and to the container they are rendering, but the
 * shell itself sometimes needs a capability too: dropping a file onto the sidebar has to become a file
 * container without the sidebar knowing which plugin — if any — provides that type. Resolution and
 * logging are identical; only the caller's name differs, and `shell` is not a plugin id so it can
 * never collide with one.
 *
 * Because the shell is not a rendered container instance, a capability invoked through this one must
 * carry its target as `containerId` in the arguments — that is the only thing `invoke` routes on.
 */
/** A type something shared from another app can be placed in, and how the share dialog offers it. */
export interface ShareTargetType {
    type: string;
    /** The type's own name, "Document". */
    name: string;
    label: string;
    accepts: ("text" | "files")[];
}

/**
 * The types that take a share (the manifest's `share`) **and** whose plugin loaded with an
 * `acceptShare` to do it — a declaration with nothing behind it would be a row that fails when tapped.
 */
export function shareTargetTypes(): ShareTargetType[] {
    return [...byContainerType.values()].flatMap((entry) =>
        entry.manifest?.share && entry.impl.acceptShare
            ? [
                  {
                      type: entry.type,
                      name: entry.manifest.name,
                      label: entry.manifest.share.label,
                      accepts: entry.manifest.share.accepts
                  }
              ]
            : []
    );
}

/** Places a share in a container, through its type's `acceptShare`, on a context nothing mounts. */
export async function placeShare(containerId: string, content: SharedContent): Promise<ShareResult> {
    const container = await ensureContainer(containerId);
    const entry = containerTypeFor(container.type);
    if (!entry?.impl.acceptShare) {
        throw new Error("That cannot take what was shared.");
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        return (await entry.impl.acceptShare(content, ctx)) ?? { open: containerId };
    } finally {
        dispose();
    }
}

/** The loaded types that open links inside Note, with their handlers ({@link LinkHandler}). */
export function linkHandlingTypes(): { type: string; handler: LinkHandler }[] {
    return [...byContainerType.values()].flatMap((entry) =>
        entry.impl.links ? [{ type: entry.type, handler: entry.impl.links }] : []
    );
}

/** Opens `url` from a container, through its type's link handler, on a context nothing mounts. */
export async function openLinkIn(containerId: string, url: string): Promise<string | undefined> {
    const container = await ensureContainer(containerId);
    const entry = containerTypeFor(container.type);
    if (!entry?.impl.links) {
        return undefined;
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        return await entry.impl.links.open(url, ctx);
    } finally {
        dispose();
    }
}

/**
 * The types a dropped file can become (the manifest's `imports`) **and** whose plugin loaded with an
 * `importFile` to do it — for the same reason as {@link shareTargetTypes}: a declaration with nothing
 * behind it would turn a file that uploads fine into one that fails.
 *
 * **Waits for the whole load pass, unbounded.** A drop in the first seconds after opening the app —
 * which is when somebody who opened it *to* drop something does it — arrived before the plugins had
 * finished loading: a `.hyl` became a file, and with the file plugin not there yet either, a PDF was
 * refused as "no installed plugin provides a file container type". {@link whenPluginsSettled} gives
 * up after four seconds so that a plugin asking from inside its own activation cannot deadlock;
 * nothing inside the pass drops files, so this waits for it to end.
 */
export async function importingTypes(): Promise<{ type: string; extensions: string[] }[]> {
    await queue.catch(() => undefined);
    return [...byContainerType.values()].flatMap((entry) =>
        entry.manifest?.imports && entry.impl.importFile
            ? [{ type: entry.type, extensions: entry.manifest.imports.extensions }]
            : []
    );
}

/** Fills the just-created `containerId` from `file`, through its type's `importFile`, on a context nothing mounts. */
export async function importInto(containerId: string, type: string, file: File): Promise<void> {
    const entry = containerTypeFor(type);
    if (!entry?.impl.importFile) {
        throw new Error(`Nothing can read a file into a ${type}.`);
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        await entry.impl.importFile(file, ctx);
    } finally {
        dispose();
    }
}

export const shellCapabilities: CapabilityRegistry = createCapabilityRegistry(
    { pluginId: "shell" },
    openContainerContext,
    whenPluginsSettled
);

// --- registry changes -------------------------------------------------------------------------------

connection.on((message) => {
    if (message.channel === "notify" && message.type === "readChanged" && message.read === "plugins") {
        void refreshPluginRegistry();
        return;
    }
    if (message.channel !== "system" || message.type !== "pluginChanged") {
        return;
    }
    logger.info(`plugin registry changed: ${message.pluginId} ${message.change}`);
    void refreshPluginRegistry();
});

/**
 * A reconnect means every `pluginChanged` frame in between was missed. Refetching is cheap — nothing
 * is reloaded unless a version actually moved.
 *
 * A *re*connect: the first connection of a window that has just asked is the same question twice in
 * the same second (ADR 0135). A desktop window's socket ends in its own app and does not drop when
 * the server does; the app checks for it on reconnecting and says `readChanged` if anything moved.
 */
/*
 * **And when the server comes back, for plugins that failed while it was gone.**
 *
 * In the desktop and Android apps the window's socket ends in the app and does not drop with the
 * server, so the reconnect above never happens there — and a plugin whose code could not be had (a
 * copy still arriving, an app that had just been woken) stayed failed until the page was reloaded:
 * "could not be loaded", and a chat that never drew. The app says when the server is back, and that
 * is the moment to try again.
 */
watch(reachability, (now, before) => {
    const failedPlugins = failures.value.some((failure) => failure.pluginId !== "");
    if (now === "online" && before !== "online" && started && (failedPlugins || status.value === "error")) {
        void refreshPluginRegistry();
    }
});

let connectedBefore = false;
watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open") {
        // Or a first connection after a first load that failed, which is the earliest good news.
        if ((connectedBefore || status.value === "error") && started) {
            void refreshPluginRegistry();
        }
        connectedBefore = true;
    }
});
