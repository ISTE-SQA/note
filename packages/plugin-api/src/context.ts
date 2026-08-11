import type { Container, ContainerPage, CreateContainerRequest, PermissionLevel, RenderMode } from "@note/protocol";
import type { LoroDoc } from "loro-crdt";
import type { Ref } from "vue";

/**
 * The platform surface a plugin sees. Two scopes:
 *
 * - {@link PluginContext} is handed to `activate` once and is about the plugin as a whole.
 * - {@link ContainerContext} is handed to every rendered instance and is about one container.
 *
 * `loro-crdt` appears here as a *type* only. A plugin must never import it at runtime: the shell owns
 * the single WASM instance and hands the document over through {@link DocumentHandle}, so two copies
 * of the runtime can never disagree about a peer id.
 */

export interface PlatformInfo {
    /** Platform version, for plugins that want to feature-detect rather than guess. */
    version: string;
    /** `light` or `dark`, reactive. Design tokens are inherited into the shadow root either way. */
    theme: Ref<"light" | "dark">;
    locale: string;
    /**
     * The signed-in user. Present so a plugin can label what it publishes about us — a collaborative
     * cursor needs a name and a stable id to pick a colour from. It is not an authorisation hint:
     * every permission question is answered by the server.
     */
    user: { id: string; displayName: string; email: string };
}

export interface ContainerApi {
    get(id: string): Promise<Container>;
    children(id: string, options?: { after?: string; limit?: number }): Promise<ContainerPage>;
    create(
        request: Pick<CreateContainerRequest, "type" | "parentId"> & Partial<CreateContainerRequest>
    ): Promise<Container>;
    update(
        id: string,
        patch: { title?: string; icon?: string | null; config?: Record<string, unknown> | null }
    ): Promise<Container>;
    move(id: string, request: { parentId: string | null; index?: number }): Promise<Container>;
    remove(id: string): Promise<void>;
    /** Fires for any container the user can see, not only this plugin's types. */
    onChanged(listener: (event: { containerId: string; parentId: string | null; change: string }) => void): () => void;
}

/**
 * A live CRDT document. `doc` is a real Loro document already synchronised with the server; local
 * mutations are picked up automatically and shipped over the platform's socket. There is no `save`,
 * and there is deliberately no way to resolve a conflict by hand (Note.md D3).
 */
export interface DocumentHandle {
    readonly containerId: string;
    readonly doc: LoroDoc;
    /** Resolves once the initial snapshot has been applied. */
    readonly ready: Promise<void>;
    /** Fires after remote updates land, so a view that is not Loro-reactive can re-read. */
    onRemoteUpdate(listener: () => void): () => void;
    /** Presence for this document — cursors, selections. Opaque to the platform. */
    presence: PresenceHandle;
}

export interface PresenceHandle {
    publish(state: Record<string, unknown>): void;
    readonly peers: Ref<PresencePeer[]>;
}

export interface PresencePeer {
    clientId: string;
    userId: string;
    displayName: string;
    state: Record<string, unknown>;
}

export interface CapabilityHandle {
    name: string;
    /** The plugin that provides it, for logging and for the settings UI. */
    providerId: string;
    invoke(args: unknown): Promise<unknown>;
}

/**
 * Cross-plugin calls (§2.5). Resolution goes through the platform rather than an import, so a missing
 * provider is a `undefined` to handle rather than a module that fails to load, and every call is
 * logged with both plugin ids.
 */
export interface CapabilityRegistry {
    get(name: string): Promise<CapabilityHandle | undefined>;
    list(): Promise<string[]>;
}

export interface CommandRegistry {
    /**
     * Adds an entry to the command palette. `keys` declares the shortcut the plugin consumes; the
     * shell keeps global shortcuts on the capture phase regardless (§2.4.4).
     */
    register(command: {
        id: string;
        label: string;
        icon?: string;
        keys?: string[];
        run(): void | Promise<void>;
    }): () => void;
}

export interface SettingsApi {
    /** This plugin's instance settings, validated against the manifest schema. Reactive. */
    readonly values: Ref<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
}

export interface UiApi {
    toast(message: string, options?: { description?: string; kind?: "info" | "success" | "warning" | "error" }): void;
    confirm(question: string, options?: { description?: string; confirmLabel?: string }): Promise<boolean>;
    /** Opens a container in the shell — a tab today, a pane once the layout engine lands. */
    open(containerId: string): void;
    /**
     * Renders another container inline, in the `embed` mode of the container contract (§5), into an
     * element the caller owns. Resolves to a disposer.
     *
     * The shell does the mounting rather than handing back a component, because the callers are
     * imperative: a CodeMirror widget and, later, a table cell. It is also the only way an embed can
     * cross plugins — a document embedding a diagram must not need to know the diagram plugin exists.
     *
     * A container the user may not read renders as a placeholder here. That decision belongs to the
     * shell precisely so it can be made without telling the plugin anything, including the title
     * (§3.3).
     */
    embed(containerId: string, element: HTMLElement, options?: { mode?: RenderMode }): Promise<() => void>;
    /**
     * Asks the user to choose a container, resolving to its id or `null` if they cancelled.
     *
     * The picker is the shell's because only the shell has the tree, the search index and the user's
     * permissions. A plugin that built its own would show containers the user cannot open.
     */
    pickContainer(options?: { title?: string; types?: string[] }): Promise<string | null>;
}

/**
 * The typed, versioned bus between shell and container instance (§2.4.4). It is in-page today; the
 * shape is chosen so the transport can become `postMessage` without touching a plugin.
 */
export interface ShellEventMap {
    "container.renamed": { containerId: string; title: string };
    "container.deleted": { containerId: string };
    "shell.themeChanged": { theme: "light" | "dark" };
    "shell.beforeUnload": Record<string, never>;
}

export interface EventBus {
    readonly protocolVersion: number;
    on<K extends keyof ShellEventMap>(event: K, listener: (payload: ShellEventMap[K]) => void): () => void;
    emit<K extends keyof ShellEventMap>(event: K, payload: ShellEventMap[K]): void;
}

export interface PluginLogger {
    debug(message: string, data?: Record<string, unknown>): void;
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
}

export interface PluginContext {
    readonly pluginId: string;
    readonly platform: PlatformInfo;
    readonly containers: ContainerApi;
    readonly capabilities: CapabilityRegistry;
    readonly commands: CommandRegistry;
    readonly settings: SettingsApi;
    readonly ui: UiApi;
    readonly events: EventBus;
    readonly log: PluginLogger;
    /**
     * Opens the CRDT document of a container the plugin is allowed to read.
     *
     * The server has been a full Loro peer since Milestone 1, but the *client's* document layer lands
     * with the editor in Milestone 3 — until then this rejects rather than handing back a handle that
     * silently drops writes. Container types whose state is structural rather than textual (the
     * directory plugin, for one) never call it.
     */
    document(containerId: string): Promise<DocumentHandle>;
}

export interface ContainerContext extends PluginContext {
    readonly containerId: string;
    /** The container row, reactive: a rename from another tab updates it in place. */
    readonly container: Ref<Container>;
    readonly permission: Ref<PermissionLevel>;
    readonly mode: RenderMode;
    /** The shadow root this instance is mounted in. Plugins that measure layout need it. */
    readonly root: ShadowRoot;
    /** Runs when the instance is unmounted — the plugin's only teardown hook. */
    onDispose(fn: () => void): void;
}
