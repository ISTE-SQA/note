/**
 * What a plugin is handed: its `PluginContext` — the platform, its settings, its socket channels and
 * platform routes, its commands and capabilities, the shell's UI — and the `ContainerContext` one
 * rendered instance of a container type sees on top of it.
 *
 * `exports` is here rather than with the other shared surfaces in `platform-apis.ts` because it is
 * the one that builds contexts itself: a type is asked what it can be exported as through a context
 * of its own, so the two are one recursion.
 */
import { createCapabilityRegistry, type ContainerContextFactory } from "@/lib/capabilities";
import { getBlob } from "@/lib/blobs";
import { connection } from "@/lib/connection";
import { documents } from "@/lib/document";
import { logger } from "@/lib/logger";
import { pluginRuntime } from "@/lib/plugin-runtime";
import { shellEvents } from "@/lib/shell-events";
import { formattingLocale } from "@/lib/system-clock";
import { theme } from "@/lib/theme";
import { openContainer } from "@/components/search/navigate";
import { api, currentUser, updateUserSettings, userSettings } from "@/state/auth";
import { createCommandRegistry } from "@/state/commands";
import { containersById, ensureContainer } from "@/state/containers";
import { registerCorner } from "@/state/corner";
import { presentInTab } from "@/state/layout";
import { createViewApi } from "@/state/plugin-views";
import { whenPluginsSettled } from "@/state/plugins/load-pass";
import { blobApi, containerApi } from "@/state/plugins/platform-apis";
import { containerTypeFor, loaded, settingsRefs, userSettingsRefs } from "@/state/plugins/registry";
import { ui } from "@/state/plugins/ui-api";
import { reachability } from "@/state/reachability";
import { pushViewStep } from "@/state/tab-history";
import { detachedViewScope, viewScope } from "@/state/view-state";
import type {
    ContainerContext,
    CoreApi,
    DocumentHandle,
    ExportApi,
    PlatformChannel,
    PluginContext,
    PluginLogger,
    SettingsApi,
    UiApi
} from "@note/plugin-api";
import { DEFAULT_EXPORT_MIME_TYPE, defaultExportOffers } from "@note/protocol";
import type { ClientMessage, Container, RenderMode } from "@note/protocol";
import { computed, ref, shallowRef, watch, type Ref } from "vue";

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

/** Forgets every memoised {@link pluginContextFor} context; the loader calls it as each refresh begins. */
export function clearPluginContexts(): void {
    listContexts.clear();
}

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
        // `async` so the refusal is a **rejection**, like every other way a call can fail. Thrown
        // synchronously, it escaped every `rpc(…).catch(…)`: offline, the chat's best-effort typing
        // indicator threw out of `send`, so Enter did nothing and the Send button took the whole view
        // down with "This view could not be rendered" (2026-11-27).
        rpc: async (request) => {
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
export const openContainerContext: ContainerContextFactory = async ({ pluginId, containerId }) => {
    await ensureContainer(containerId);
    return createContainerContext({
        pluginId,
        containerId,
        mode: "embed",
        root: document.createElement("div").attachShadow({ mode: "open" })
    });
};
